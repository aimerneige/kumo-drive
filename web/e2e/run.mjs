// End-to-end tests in a real browser. Starts its own server on a temporary
// data directory, so nothing outside it is touched.
//
//   KUMO_BIN=../server/kumo npm run e2e [flow|shared|pseudo]
//   CHROME=/path/to/chrome and SHOTS=dir are optional.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { chromium } from 'playwright-core'

const root = path.resolve(import.meta.dirname, '..')
const only = process.argv[2]
const bin = path.resolve(process.env.KUMO_BIN ?? path.join(root, '../server/kumo'))
const ADMIN = { username: 'root', password: 'password1' }
const procs = []
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kumo-e2e-'))
let port = 18100 + Math.floor(Math.random() * 800)

async function up(url) {
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(url)).ok) return url
    } catch {}
    await new Promise((r) => setTimeout(r, 100))
  }
  throw new Error(`${url} did not start`)
}
async function server(name, env = {}) {
  const p = port++
  const log = fs.openSync(path.join(tmp, `${name}.log`), 'w')
  procs.push(spawn(bin, { env: { ...process.env, KUMO_ADDR: `127.0.0.1:${p}`, KUMO_DATA_DIR: path.join(tmp, name), ...env }, stdio: ['ignore', log, log] }))
  await up(`http://127.0.0.1:${p}/api/bootstrap`)
  return `http://127.0.0.1:${p}`
}
const asAdmin = { KUMO_ADMIN_USERNAME: ADMIN.username, KUMO_ADMIN_PASSWORD: ADMIN.password }

// Chrome renames non-ASCII downloads to "download" without a UTF-8 locale.
const browser = await chromium.launch({ env: { ...process.env, LC_ALL: 'C.UTF-8' }, executablePath: process.env.CHROME, channel: process.env.CHROME ? undefined : 'chrome' })
async function open(url, opts = {}) {
  const ctx = await browser.newContext({ locale: 'en-US', viewport: { width: 1280, height: 800 }, acceptDownloads: true, ...opts })
  ctx.setDefaultTimeout(8000)
  const page = await ctx.newPage()
  page.problems = []
  page.on('pageerror', (e) => page.problems.push(String(e)))
  page.on('console', (m) => m.type() === 'error' && !/status of 4\d\d/.test(m.text()) && page.problems.push(m.text()))
  await page.goto(url)
  return page
}
const shot = async (page, name) => {
  if (!process.env.SHOTS) return
  await page.waitForTimeout(700)
  await page.screenshot({ path: path.join(process.env.SHOTS, `${name}.png`) })
}
const signIn = async (page, u) => {
  await page.locator('input[name=username]').fill(u.username)
  await page.locator('input[name=password]').fill(u.password)
  await page.locator('button[type=submit]').click()
}
const item = (page, name) => page.locator(`.item[aria-label="${name}"]`)
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAoAAAAKCAYAAACNMs+9AAAAFUlEQVR42mNk+M9Qz0AEYBxVSF+FAAhKDveksOjmAAAAAElFTkSuQmCC', 'base64')

const tests = {
  /** First run in Japanese, then everyday file work with mouse and keyboard. */
  async flow() {
    const url = await server('flow')
    const code = /setup code\s+(\w+)/.exec(fs.readFileSync(path.join(tmp, 'flow.log'), 'utf8'))[1]
    const page = await open(url, { locale: 'ja-JP' })
    await page.getByRole('heading', { name: 'ドライブを設定' }).waitFor()
    assert.equal(await page.locator('html').getAttribute('lang'), 'ja')
    await page.getByLabel('セットアップコード').fill('wrong')
    await signIn(page, ADMIN)
    await page.getByText('セットアップコードが違います').waitFor()
    await page.getByLabel('セットアップコード').fill(code)
    await page.locator('button[type=submit]').click()
    await page.getByText('ファイルの置き場所です').waitFor()

    // switching language needs no reload and is remembered by the account
    await page.getByRole('button', { name: '言語' }).click()
    await page.getByRole('menuitemradio', { name: '简体中文' }).click()
    await page.getByText('这里存放你的文件').waitFor()
    await page.getByRole('button', { name: '语言' }).click()
    await page.getByRole('menuitemradio', { name: 'English' }).click()
    await page.getByText('A place for your files').waitFor()
    await page.waitForFunction(async () => (await (await fetch('/api/bootstrap')).json()).user.locale === 'en')

    await page.getByRole('button', { name: 'New', exact: true }).click()
    await page.getByRole('menuitem', { name: 'New folder' }).click()
    await page.getByLabel('Folder name').fill('写真')
    await page.keyboard.press('Enter')
    await item(page, '写真').waitFor()

    const pick = (files) => page.locator('input[data-kind=files]').setInputFiles(files)
    const big = Buffer.alloc(9 * 1024 * 1024, 7) // more than one chunk
    await pick([
      { name: 'notes10.txt', mimeType: 'text/plain', buffer: Buffer.from('hello 世界') },
      { name: 'notes9.txt', mimeType: 'text/plain', buffer: Buffer.from([0x93, 0xfa, 0x96, 0x7b]) }, // 日本 in Shift_JIS
      { name: 'dot.png', mimeType: 'image/png', buffer: png },
      { name: 'big.bin', mimeType: '', buffer: big },
    ])
    await page.getByText('4 uploads complete').waitFor()
    const names = () => page.locator('.item .name').allTextContents()
    await item(page, 'big.bin').waitFor()
    assert.deepEqual(await names(), ['写真', 'big.bin', 'dot.png', 'notes9.txt', 'notes10.txt']) // natural order

    // same name again: asked, then kept side by side
    await pick([{ name: 'notes9.txt', mimeType: 'text/plain', buffer: Buffer.from('v2') }])
    await page.getByText('1 file already exists').waitFor()
    await page.getByRole('button', { name: 'Keep both' }).click()
    await item(page, 'notes9 (1).txt').waitFor()

    await item(page, 'dot.png').locator('img.in').waitFor()
    await shot(page, 'grid')

    // preview, arrow keys, legacy encoding, back button
    await item(page, 'notes9 (1).txt').dblclick()
    await page.getByText('v2').waitFor()
    await page.keyboard.press('ArrowRight')
    await page.locator('pre', { hasText: '日本' }).waitFor()
    await page.keyboard.press('ArrowRight')
    await page.locator('pre', { hasText: 'hello 世界' }).waitFor()
    await page.keyboard.press('Escape')
    await page.locator('.viewer').waitFor({ state: 'detached' })

    // one click opens a folder; a right click or its menu selects nothing
    await item(page, '写真').click()
    await page.getByText('This folder is empty').waitFor()
    await page.goBack()
    await item(page, 'dot.png').click({ button: 'right' })
    await page.keyboard.press('Escape')
    assert.equal(await page.locator('.selbar').count(), 0)
    await item(page, 'dot.png').click()
    await page.locator('.viewer').waitFor()
    await page.keyboard.press('Escape')
    await page.locator('.viewer').waitFor({ state: 'detached' })

    // drag two files into the folder
    await item(page, 'dot.png').hover()
    await item(page, 'dot.png').getByRole('checkbox').click()
    await item(page, 'big.bin').click({ modifiers: ['Control'] })
    await page.getByText('2 selected').waitFor()
    await item(page, 'dot.png').dragTo(item(page, '写真'))
    await page.getByText('Moved 2 items to 写真').waitFor()
    await item(page, 'dot.png').waitFor({ state: 'detached' })

    // trash with the keyboard, then undo
    await item(page, 'notes10.txt').click({ modifiers: ['Control'] })
    await page.keyboard.press('Delete')
    await item(page, 'notes10.txt').waitFor({ state: 'detached' })
    await page.getByRole('button', { name: 'Undo' }).click()
    await item(page, 'notes10.txt').waitFor()

    await item(page, 'notes10.txt').focus() // no selection needed
    await page.keyboard.press('F2')
    await page.getByLabel('Name', { exact: true }).fill('ノート.txt')
    await page.keyboard.press('Enter')
    await item(page, 'ノート.txt').waitFor()

    await page.getByRole('searchbox').fill('のーと')
    await page.getByRole('heading', { name: 'Results for “のーと”' }).waitFor()
    await item(page, 'ノート.txt').waitFor()
    await page.getByRole('button', { name: 'List view' }).or(page.getByRole('radio', { name: 'List view' })).click()
    await shot(page, 'search-list')

    // folder download arrives as a zip named after the folder
    await page.goto(`${url}/files`)
    await item(page, '写真').click({ button: 'right' })
    const [dl] = await Promise.all([page.waitForEvent('download'), page.getByRole('menuitem', { name: 'Download' }).click()])
    assert.equal(dl.suggestedFilename(), '写真.zip')
    assert.ok(fs.statSync(await dl.path()).size > big.length)
    assert.deepEqual(page.problems, [])
  },

  /** A viewer sees only what is shared; public links work without an account. */
  async shared() {
    const url = await server('shared', asAdmin)
    const page = await open(url)
    await signIn(page, ADMIN)
    await page.getByText('A place for your files').waitFor()
    await page.evaluate(async () => {
      const call = async (m, p, b) => (await fetch(`/api${p}`, { method: m, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) })).json().catch(() => {})
      const d = await call('POST', '/folders', { name: 'Handbook' })
      await call('POST', '/folders', { name: 'Private' })
      const up = await call('POST', '/uploads', { parent_id: d.id, name: 'guide.txt', size: 5 })
      const done = await fetch(`/api/uploads/${up.id}?offset=0`, { method: 'PATCH', headers: { 'Content-Type': 'application/octet-stream' }, body: 'guide' })
      await call('POST', `/nodes/${(await done.json()).node.id}/links`, {})
    })
    // administrator adds a viewer
    await page.goto(`${url}/admin/users`)
    await page.getByRole('button', { name: 'Add user' }).click()
    await page.getByLabel('Username').fill('vic')
    await page.getByLabel('Display name').fill('Vic')
    await page.getByLabel('Password', { exact: true }).fill('password1')
    await page.getByRole('button', { name: 'Create', exact: true }).click()
    await page.locator('.user-row', { hasText: 'Vic' }).waitFor()
    await shot(page, 'users')

    await page.goto(`${url}/files`)
    await item(page, 'Handbook').click({ button: 'right' })
    await page.getByRole('menuitem', { name: 'Share' }).click()
    await page.getByLabel('Add people by name or username').fill('vic')
    await page.locator('.people-results .pick-row').click()
    await page.locator('.people .person', { hasText: 'Vic' }).getByText('Can view').waitFor()
    await page.getByRole('button', { name: 'Create link' }).click()
    await page.getByLabel('Password (optional)').fill('open sesame')
    await page.getByRole('button', { name: 'Create link' }).click()
    const link = await page.locator('.link-row code').textContent()
    const inner = page.locator('.link-row', { hasText: 'guide.txt' }) // shared separately, listed here too
    await inner.waitFor()
    await inner.scrollIntoViewIfNeeded()
    await shot(page, 'share')
    await inner.getByRole('button', { name: 'Delete link' }).click()
    await inner.waitFor({ state: 'detached' })

    const vic = await open(url, { locale: 'zh-TW' }) // falls to Simplified, not English
    await signIn(vic, { username: 'vic', password: 'password1' })
    await item(vic, 'Handbook').waitFor()
    assert.equal(await vic.locator('.item').count(), 1)
    assert.equal(await vic.locator('.fab').count(), 0)
    assert.equal(await vic.getByText('回收站').count(), 0)
    await item(vic, 'Handbook').dblclick()
    await item(vic, 'guide.txt').click({ button: 'right' })
    const menu = await vic.getByRole('menuitem').allTextContents()
    assert.deepEqual(menu, ['预览', '下载', '添加星标', '详细信息'])
    await vic.keyboard.press('Escape')
    await vic.goto(`${url}/admin/users`)
    await item(vic, 'Handbook').waitFor() // sent home

    const anon = await open(link)
    await anon.getByLabel('Password', { exact: true }).fill('nope')
    await anon.getByRole('button', { name: 'Open' }).click()
    await anon.getByText('Wrong password.').waitFor()
    await anon.getByLabel('Password', { exact: true }).fill('open sesame')
    await anon.getByRole('button', { name: 'Open' }).click()
    await item(anon, 'guide.txt').click()
    await anon.locator('pre', { hasText: 'guide' }).waitFor()
    for (const p of [page, vic, anon]) assert.deepEqual(p.problems, [])
  },

  /** Every visible text must come from a locale file, on every page. */
  async pseudo() {
    const url = await server('pseudo', asAdmin)
    const vite = port++
    procs.push(spawn(path.join(root, 'node_modules/.bin/vite'), ['--host', '127.0.0.1', '--port', String(vite), '--strictPort'], { cwd: root, env: { ...process.env, VITE_PSEUDO: '1', KUMO_API: url }, stdio: 'ignore' }))
    const base = await up(`http://127.0.0.1:${vite}`)
    const page = await open(base)
    await page.evaluate(() => localStorage.setItem('kumo.locale', 'en-XA'))
    await page.reload()
    const check = async (where) => {
      await page.waitForTimeout(400)
      const bad = await page.evaluate(() => {
        const out = []
        const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
        for (let n; (n = walk.nextNode()); ) {
          const el = n.parentElement
          const text = n.data.trim()
          if (!/\p{L}/u.test(text) || /⟦|⟧/.test(text) || el.closest('[translate=no], script, style, legend')) continue
          // formatted numbers, sizes and dates come from Intl
          if (/^[\d.,:%\s/]*(bytes?|kB|MB|GB|TB|AM|PM|now|yesterday|\d+ (minutes?|days?) ago|[A-Z][a-z]{2} \d+, \d{4})*[\d.,:%\s/]*$/.test(text)) continue
          const inside = el.closest('p, h1, h2, h3, small, span, label, button')?.textContent ?? ''
          if (/⟦.*⟧/s.test(inside)) continue // a tag within a message
          out.push(text)
        }
        for (const el of document.querySelectorAll('[aria-label], [title], [placeholder], [data-tip]'))
          for (const a of ['aria-label', 'title', 'placeholder', 'data-tip']) {
            const v = el.getAttribute(a)?.trim()
            if (v && /\p{L}/u.test(v) && !v.includes('⟦') && !el.closest('[translate=no], .item, .seeds') && !/^(root|sample|Kumo Drive)|\d{4}/.test(v)) out.push(`${a}=${v}`)
          }
        // pseudo text is 30% longer: buttons must still fit
        for (const el of document.querySelectorAll('.btn, .chip, .segmented button')) if (el.scrollWidth > el.clientWidth + 1) out.push(`overflow: ${el.textContent}`)
        if (document.documentElement.scrollWidth > innerWidth) out.push('page scrolls sideways')
        return out
      })
      assert.deepEqual(bad, [], `untranslated or overflowing text on ${where}`)
      assert.deepEqual(page.problems, [], where)
      await shot(page, `pseudo-${where.replace(/\W+/g, '-')}`)
    }
    await check('login')
    await page.locator('input[name=username]').fill('x')
    await page.locator('input[name=password]').fill('x')
    await page.locator('button[type=submit]').click()
    await page.locator('.form-error').waitFor()
    await check('login error')
    await signIn(page, ADMIN)
    await page.locator('.empty').waitFor()
    await check('empty drive')
    await page.locator('input[data-kind=files]').setInputFiles([{ name: 'sample.txt', mimeType: 'text/plain', buffer: Buffer.from('x') }])
    await item(page, 'sample.txt').waitFor()
    await check('grid with upload')
    await page.locator('.fab').click()
    await check('new menu')
    await page.keyboard.press('Escape')
    await item(page, 'sample.txt').click({ modifiers: ['Control'] })
    await check('selection')
    await page.locator('.selbar .icon-btn').last().click()
    await check('item menu')
    await page.getByRole('menuitem').nth(2).click()
    await page.locator('.share').waitFor()
    await check('share')
    await page.keyboard.press('Escape')
    for (const p of ['shared', 'recent', 'starred', 'trash', 'search?q=zzz', 'settings', 'admin/overview', 'admin/users', 'admin/settings', 'admin/audit']) {
      await page.goto(`${base}/${p}`)
      await page.locator('.empty, .items .item, .panel').first().waitFor()
      await check(p)
    }
  },
}

let failed = 0
await Promise.all(Object.entries(tests).filter(([n]) => !only || n === only).map(async ([name, fn]) => {
  const t = Date.now()
  try {
    await fn()
    console.log(`ok   ${name} (${((Date.now() - t) / 1000).toFixed(1)}s)`)
  } catch (e) {
    failed++
    console.log(`FAIL ${name}\n${e.stack}`)
    if (process.env.SHOTS) for (const [i, c] of browser.contexts().entries()) for (const p of c.pages()) await p.screenshot({ path: path.join(process.env.SHOTS, `fail-${name}-${i}.png`) }).catch(() => {})
  }
}))
await browser.close()
for (const p of procs) p.kill()
fs.rmSync(tmp, { recursive: true, force: true })
process.exit(failed ? 1 : 0)
