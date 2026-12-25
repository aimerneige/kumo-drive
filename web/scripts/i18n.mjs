// Checks translations and generates src/i18n/messages.gen.ts.
//
//   npm run i18n                regenerate types, report problems
//   npm run i18n -- --check     same, but fail on problems (used by the build)
//   npm run i18n -- --new fr    start a new language
import fs from 'node:fs'
import path from 'node:path'
import { parse, TYPE } from '@formatjs/icu-messageformat-parser'

const root = path.resolve(import.meta.dirname, '..')
const dir = path.join(root, 'src/i18n/locales')
const SOURCE = 'en'
const args = process.argv.slice(2)
const problems = []
const problem = (s) => problems.push(s)
const read = (f) => JSON.parse(fs.readFileSync(f, 'utf8'))

if (args[0] === '--new') {
  const tag = Intl.getCanonicalLocales(args[1])[0]
  const to = path.join(dir, tag)
  if (fs.existsSync(to)) throw new Error(`${tag} already exists`)
  fs.mkdirSync(to)
  const nativeName = new Intl.DisplayNames(tag, { type: 'language' }).of(tag)
  fs.writeFileSync(path.join(to, 'meta.json'), JSON.stringify({ nativeName, complete: false }, null, 2) + '\n')
  for (const f of fs.readdirSync(path.join(dir, SOURCE))) if (f !== 'meta.json') fs.writeFileSync(path.join(to, f), '{}\n')
  console.log(`Created ${path.relative(root, to)} (${nativeName}). Copy keys from locales/${SOURCE}; untranslated ones fall back.`)
  process.exit()
}

const flatten = (o, p, out = {}) => {
  for (const [k, v] of Object.entries(o)) typeof v === 'string' ? (out[`${p}.${k}`] = v) : flatten(v, `${p}.${k}`, out)
  return out
}

/** Collects parameter types, and the plural forms each message handles. */
function inspect(ast, params = {}, plurals = []) {
  for (const n of ast) {
    if (n.type === TYPE.argument) params[n.value] ??= 'string | number'
    if (n.type === TYPE.number) params[n.value] = 'number'
    if (n.type === TYPE.date || n.type === TYPE.time) params[n.value] = 'Date | number'
    if (n.type === TYPE.select) params[n.value] = Object.keys(n.options).filter((k) => k !== 'other').map((k) => `'${k}'`).concat('(string & {})').join(' | ')
    if (n.type === TYPE.plural) {
      params[n.value] = 'number'
      plurals.push({ type: n.pluralType, forms: Object.keys(n.options) })
    }
    if (n.type === TYPE.tag) {
      params[n.value] = 'Tag'
      inspect(n.children, params, plurals)
    }
    if (n.options) for (const o of Object.values(n.options)) inspect(o.value, params, plurals)
  }
  return { params, plurals }
}

const tags = fs.readdirSync(dir)
const all = {}
for (const tag of tags) {
  if (Intl.getCanonicalLocales(tag)[0] !== tag) problem(`${tag}: not a canonical BCP 47 tag`)
  const meta = read(path.join(dir, tag, 'meta.json'))
  if (meta.fallback && !tags.includes(meta.fallback)) problem(`${tag}: unknown fallback ${meta.fallback}`)
  const messages = {}
  for (const f of fs.readdirSync(path.join(dir, tag)).sort()) if (f !== 'meta.json') flatten(read(path.join(dir, tag, f)), f.replace('.json', ''), messages)
  const parsed = {}
  for (const [k, text] of Object.entries(messages)) {
    try {
      parsed[k] = inspect(parse(text))
    } catch (e) {
      problem(`${tag}: ${k}: invalid ICU message: ${e.message}`)
    }
  }
  all[tag] = { meta, messages, parsed }
}

const src = all[SOURCE]
const keys = Object.keys(src.messages)
for (const tag of tags) {
  const l = all[tag]
  const missing = keys.filter((k) => !(k in l.messages))
  if (l.meta.complete) for (const k of missing) problem(`${tag}: missing ${k}`)
  for (const [k, p] of Object.entries(l.parsed)) {
    const s = src.parsed[k]
    if (!s) {
      problem(`${tag}: ${k} does not exist in ${SOURCE}`)
      continue
    }
    const [a, b] = [Object.keys(s.params).sort().join(), Object.keys(p.params).sort().join()]
    if (a !== b) problem(`${tag}: ${k}: parameters are {${b}}, expected {${a}}`)
    for (const { type, forms } of p.plurals)
      for (const c of new Intl.PluralRules(tag, { type }).resolvedOptions().pluralCategories)
        if (c !== 'many' && !forms.includes(c)) problem(`${tag}: ${k}: plural form "${c}" is missing`)
  }
  const done = keys.length - missing.length
  console.log(`${tag.padEnd(8)} ${l.meta.nativeName.padEnd(10)} ${done}/${keys.length} (${Math.floor((done / keys.length) * 100)}%)`)
}

// Codes the server can send must all be translatable.
const go = (f) => fs.readFileSync(path.join(root, '../server/internal', f), 'utf8')
if (fs.existsSync(path.join(root, '../server'))) {
  for (const [, code] of go('apierr/apierr.go').matchAll(/def\(\d+, "(\w+)"\)/g))
    if (!keys.includes(`errors.${code}`)) problem(`server error code "${code}" has no message errors.${code}`)
  for (const f of ['auth.go', 'admin.go', 'nodes.go', 'sharing.go'])
    for (const [, code] of go(`httpapi/${f}`).matchAll(/a\.audit\(c, \S+, "(\w+)"/g))
      if (!keys.includes(`admin.audit.action.${code}`)) problem(`audit action "${code}" has no message admin.audit.action.${code}`)
}

// Unused messages, and text written into components instead of locale files.
const sources = fs.readdirSync(path.join(root, 'src'), { recursive: true }).filter((f) => /\.tsx?$/.test(f) && !f.includes('.gen.'))
let code = ''
for (const f of sources) {
  const text = fs.readFileSync(path.join(root, 'src', f), 'utf8')
  code += text
  if (/[\u3040-\u30ff\u4e00-\u9fff]/.test(text)) problem(`src/${f}: contains Chinese or Japanese text; move it to locales/`)
}
const dynamic = [...code.matchAll(/`([a-z]+(?:\.\w+)*\.)\$\{/gi)].map((m) => m[1]) // `errors.${code}`
for (const k of keys) if (!code.includes(`'${k}'`) && !dynamic.some((p) => k.startsWith(p))) problem(`${k} is never used`)

const lines = Object.entries(src.parsed)
const gen = `// Generated by \`npm run i18n\`. Do not edit.
import type { ReactNode } from 'react'

type Tag = (chunks: ReactNode) => ReactNode

export interface MessageParams {
${lines.filter(([, p]) => Object.keys(p.params).length).map(([k, p]) => `  '${k}': { ${Object.entries(p.params).map(([n, t]) => `${n}: ${t}`).join('; ')} }`).join('\n')}
}

export type MessageKey =
${keys.map((k) => `  | '${k}'`).join('\n')}
`
const out = path.join(root, 'src/i18n/messages.gen.ts')
if (!fs.existsSync(out) || fs.readFileSync(out, 'utf8') !== gen) fs.writeFileSync(out, gen)

for (const p of problems) console.error(`  ✗ ${p}`)
if (problems.length) {
  console.error(`${problems.length} problem(s)`)
  if (args.includes('--check')) process.exit(1)
} else console.log('i18n: no problems')
