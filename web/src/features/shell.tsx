import { useQuery } from '@tanstack/react-query'
import { AnimatePresence, motion } from 'motion/react'
import { useEffect, useRef, useState } from 'react'
import { Link, NavLink, Outlet, useLocation, useNavigate, useSearchParams } from 'react-router'
import { useI18n } from '../i18n'
import { api } from '../lib/api'
import { canWrite, queryClient, refreshFiles, useAct, useBoot, useMe } from '../lib/session'
import { cancelUpload, clearFinished, enqueue, fromInput, isActive, pauseUpload, resumeUpload, setUploadListener, useUploads, type Upload } from '../lib/uploads'
import { Avatar, bouncy, Icon, IconButton, Meter, ripple, spring, WavyProgress, type IconName } from '../ui/core'
import { below, Menu, useModal, type Anchor } from '../ui/overlay'
import { LocaleMenu, Logo, ThemeButton } from './auth'
import { useDrag, useHere } from './browser'
import { DialogHost, useDialog, useFileActions } from './dialogs'
import { FileIcon } from './items'

interface NavDef { to: string; key: 'files' | 'shared' | 'recent' | 'starred' | 'trash' | 'admin'; icon: IconName; on: IconName; also?: string }
const NAV: NavDef[] = [
  { to: '/files', key: 'files', icon: 'cloud', on: 'cloud-fill', also: '/folder' },
  { to: '/shared', key: 'shared', icon: 'group', on: 'group-fill' },
  { to: '/recent', key: 'recent', icon: 'schedule', on: 'schedule-fill' },
  { to: '/starred', key: 'starred', icon: 'star', on: 'star-fill' },
  { to: '/trash', key: 'trash', icon: 'delete', on: 'delete-fill' },
  { to: '/admin', key: 'admin', icon: 'admin_panel_settings', on: 'admin_panel_settings-fill' },
]

function useNav() {
  const me = useMe()
  return NAV.filter((n) => (n.key !== 'admin' || me.role === 'admin') && (canWrite(me) || !['files', 'trash'].includes(n.key)))
}

function NavItems({ pill, items }: { pill: string; items: NavDef[] }) {
  const { t } = useI18n()
  const { pathname } = useLocation()
  const drag = useDrag((s) => s.nodes)
  const act = useFileActions()
  const [over, setOver] = useState<string | null>(null)
  return items.map((n) => {
    const on = pathname.startsWith(n.to) || (!!n.also && pathname.startsWith(n.also))
    const target = !!drag && (n.key === 'trash' || (n.key === 'files' && drag.every((d) => d.perm === 'own')))
    return (
      <NavLink key={n.key} to={n.to} draggable={false} onPointerDown={ripple} className={`nav-item state ${on ? 'on' : ''} ${over === n.key ? 'drop' : ''} ${target ? 'target' : ''}`}
        onDragOver={(e) => { if (target) { e.preventDefault(); setOver(n.key) } }} onDragLeave={() => setOver(null)}
        onDrop={(e) => {
          e.preventDefault()
          setOver(null)
          useDrag.setState({ nodes: null })
          if (!drag) return
          if (n.key === 'trash') act.trash.mutate(drag)
          else act.move.mutate({ nodes: drag, to: '', folder: t('nav.files') })
        }}>
        <span className="nav-icon">{on && <motion.span layoutId={pill} className="nav-pill" transition={bouncy} />}<Icon name={on ? n.on : n.icon} /></span>
        <span className="nav-label">{t(`nav.${n.key}`)}</span>
      </NavLink>
    )
  })
}

export function Usage() {
  const { t, fmt } = useI18n()
  const q = useQuery({ queryKey: ['usage'], queryFn: () => api<{ used: number; quota: number }>('GET', '/me/usage') })
  if (!q.data) return null
  const { used, quota } = q.data
  const text = quota ? t('nav.storage', { used: fmt.bytes(used), total: fmt.bytes(quota) }) : t('nav.storageUnlimited', { used: fmt.bytes(used) })
  return <div className="usage">{quota > 0 && <Meter value={used / quota} label={text} />}<small>{text}</small></div>
}

/** New button: springs open into a stack of actions. */
function Fab() {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const dialog = useDialog((s) => s.open)
  const here = useHere()
  const files = useRef<HTMLInputElement>(null)
  const folder = useRef<HTMLInputElement>(null)
  const input = (ref: typeof files, dir?: boolean) => (
    <input ref={ref} type="file" multiple hidden data-kind={dir ? 'folder' : 'files'} {...(dir ? { webkitdirectory: '' } : {})}
      onChange={(e) => { void enqueue(fromInput(e.target.files!), here.id, here.name); e.target.value = '' }} />
  )
  const items: { label: string; icon: IconName; run(): void }[] = [
    { label: t('nav.newFolder'), icon: 'create_new_folder', run: () => dialog({ type: 'newFolder', parentId: here.id }) },
    { label: t('nav.uploadFiles'), icon: 'upload_file', run: () => files.current!.click() },
    { label: t('nav.uploadFolder'), icon: 'drive_folder_upload', run: () => folder.current!.click() },
  ]
  return (
    <div className="fab-area">
      {input(files)}{input(folder, true)}
      <motion.button type="button" className={`fab state ${open ? 'open' : ''}`} disabled={!here.writable} aria-expanded={open} aria-haspopup="menu" onPointerDown={ripple} onClick={() => setOpen(!open)}
        whileTap={{ scale: 0.94 }} transition={bouncy}>
        <motion.span className="fab-icon" animate={{ rotate: open ? 135 : 0 }} transition={bouncy}><Icon name="add" /></motion.span>
        <span className="fab-label">{t('nav.new')}</span>
      </motion.button>
      <AnimatePresence>{open && <FabMenu items={items} close={() => setOpen(false)} />}</AnimatePresence>
    </div>
  )
}

function FabMenu({ items, close }: { items: { label: string; icon: IconName; run(): void }[]; close(): void }) {
  const ref = useRef<HTMLDivElement>(null)
  useModal(ref, close)
  return (
    <>
      <div className="fab-scrim" onPointerDown={close} />
      <div ref={ref} className="fab-menu" role="menu" data-modal tabIndex={-1}>
        {items.map((it, i) => (
          <motion.button key={it.icon} type="button" role="menuitem" className="fab-item state" onPointerDown={ripple} onClick={() => { close(); it.run() }}
            initial={{ opacity: 0, scale: 0.4, y: -20 }} animate={{ opacity: 1, scale: 1, y: 0, transition: { ...bouncy, delay: i * 0.035 } }} exit={{ opacity: 0, scale: 0.6, transition: { duration: 0.12, delay: (items.length - 1 - i) * 0.02 } }}>
            <Icon name={it.icon} /><span>{it.label}</span>
          </motion.button>
        ))}
      </div>
    </>
  )
}

function SearchBar() {
  const { t } = useI18n()
  const navigate = useNavigate()
  const { pathname } = useLocation()
  const [params] = useSearchParams()
  const current = pathname === '/search' ? (params.get('q') ?? '') : ''
  const [q, setQ] = useState(current)
  const timer = useRef(0)
  const composing = useRef(false)
  useEffect(() => setQ(current), [current])
  useEffect(() => () => clearTimeout(timer.current), [])
  const go = (v: string) => {
    clearTimeout(timer.current)
    const on = pathname === '/search'
    if (!v.trim() && !on) return
    const p = new URLSearchParams(on ? params : '')
    p.set('q', v.trim())
    p.delete('preview')
    navigate(`/search?${p}`, { replace: on })
  }
  // Searching mid-composition would look up half-typed kana or pinyin.
  const later = (v: string) => {
    clearTimeout(timer.current)
    if (!composing.current) timer.current = window.setTimeout(() => go(v), 350)
  }
  return (
    <form className="search" role="search" onSubmit={(e) => { e.preventDefault(); if (!composing.current) go(q) }}>
      <Icon name="search" />
      <input type="search" value={q} placeholder={t('nav.search')} aria-label={t('nav.search')} enterKeyHint="search"
        onCompositionStart={() => (composing.current = true)} onCompositionEnd={(e) => { composing.current = false; later(e.currentTarget.value) }}
        onChange={(e) => { setQ(e.target.value); later(e.target.value) }} />
      {q && <IconButton icon="close" size="small" label={t('common.clear')} onClick={() => { setQ(''); go('') }} />}
    </form>
  )
}

function AccountButton() {
  const { t } = useI18n()
  const me = useMe()
  const navigate = useNavigate()
  const [at, setAt] = useState<Anchor | null>(null)
  const out = useAct(() => api('POST', '/auth/logout'), { refresh: [['bootstrap']], done: () => { queryClient.removeQueries({ predicate: (q) => q.queryKey[0] !== 'bootstrap' }); navigate('/') } })
  return (
    <>
      <button type="button" className="account state" aria-label={t('nav.account')} data-tip={me.display_name} onClick={(e) => setAt(below(e.currentTarget, 'end'))}><Avatar name={me.display_name} id={me.id} size={36} /></button>
      <Menu anchor={at} onClose={() => setAt(null)}
        header={<div className="account-head"><Avatar name={me.display_name} id={me.id} size={56} /><b translate="no">{me.display_name}</b><small className="muted">{t(`common.role.${me.role}`)}</small></div>}
        items={[
          { label: t('nav.settings'), icon: 'settings', onSelect: () => navigate('/settings') },
          { label: t('nav.signOut'), icon: 'logout', onSelect: () => out.mutate() },
        ]} />
    </>
  )
}

function Announcement() {
  const { localized, t } = useI18n()
  const { site } = useBoot()
  const text = localized(site.announcement, site.default_locale)
  const [hidden, setHidden] = useState(() => sessionStorage.getItem('kumo.announce'))
  return (
    <AnimatePresence initial={false}>
      {text && hidden !== text && (
        <motion.div className="announce" initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={spring}>
          <div><Icon name="campaign-fill" /><p>{text}</p><IconButton icon="close" size="small" label={t('common.close')} onClick={() => { sessionStorage.setItem('kumo.announce', text); setHidden(text) }} /></div>
        </motion.div>
      )}
    </AnimatePresence>
  )
}

export function Shell() {
  const { t, localized } = useI18n()
  const { site, user } = useBoot()
  const nav = useNav()
  const [drawer, setDrawer] = useState(false)
  const { pathname } = useLocation()
  useEffect(() => setUploadListener(refreshFiles), [])
  useEffect(() => setDrawer(false), [pathname])
  const side = (pill: string) => (
    <>
      {canWrite(user) && pill === 'side' && <Fab />}
      <nav aria-label={t('nav.menu')}><NavItems pill={pill} items={nav} /></nav>
      {canWrite(user) && <Usage />}
    </>
  )
  return (
    <div className="shell">
      <header className="topbar">
        <span className="only-small"><IconButton icon="menu" label={t('nav.menu')} onClick={() => setDrawer(true)} /></span>
        <Link to="/" className="brand"><Logo /><b translate="no">{localized(site.name, site.default_locale)}</b></Link>
        <SearchBar />
        <div className="topbar-end"><span className="only-large"><ThemeButton /></span><span className="only-large"><LocaleMenu /></span><AccountButton /></div>
      </header>
      <aside className="side">{side('side')}</aside>
      <AnimatePresence>{drawer && <Drawer close={() => setDrawer(false)}>{side('drawer')}<div className="drawer-tools"><ThemeButton /><LocaleMenu withLabel /></div></Drawer>}</AnimatePresence>
      <main className="main"><Announcement /><Outlet /></main>
      <nav className="bottombar" aria-label={t('nav.menu')}><NavItems pill="bottom" items={nav.filter((n) => n.key !== 'admin').slice(0, 5)} /></nav>
      <UploadPanel />
      <DialogHost />
    </div>
  )
}

function Drawer({ close, children }: { close(): void; children: React.ReactNode }) {
  const ref = useRef<HTMLDivElement>(null)
  useModal(ref, close)
  const off = document.documentElement.dir === 'rtl' ? '100%' : '-100%'
  return (
    <motion.div className="scrim drawer-scrim" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} onPointerDown={(e) => e.target === e.currentTarget && close()}>
      <motion.div ref={ref} data-modal tabIndex={-1} className="drawer" initial={{ x: off }} animate={{ x: 0 }} exit={{ x: off }} transition={{ type: 'spring', duration: 0.4, bounce: 0 }}>{children}</motion.div>
    </motion.div>
  )
}

function UploadPanel() {
  const { t, fmt } = useI18n()
  const { items, speed } = useUploads()
  const [open, setOpen] = useState(true)
  const active = items.filter(isActive)
  const failed = items.filter((i) => i.state === 'error').length
  const total = items.reduce((s, i) => s + i.size, 0)
  const sent = items.reduce((s, i) => s + (i.state === 'error' ? i.size : i.sent), 0)
  const running = items.some((i) => i.state === 'running')
  const title = active.length ? t('upload.uploading', { count: active.length }) : failed ? t('upload.failed', { count: failed }) : t('upload.finished', { count: items.length })
  useEffect(() => { if (active.length === 0 && !failed && items.length) { const id = setTimeout(clearFinished, 6000); return () => clearTimeout(id) } }, [active.length, failed, items.length])
  return (
    <AnimatePresence>
      {items.length > 0 && (
        <motion.section className="uploads" aria-label={title} initial={{ y: 120, opacity: 0, scale: 0.9 }} animate={{ y: 0, opacity: 1, scale: 1 }} exit={{ y: 120, opacity: 0 }} transition={bouncy}>
          <header>
            <div><b>{title}</b>{running && speed > 0 && total > sent && <small>{t('upload.left', { time: fmt.duration((total - sent) / speed) })}</small>}</div>
            <IconButton icon={open ? 'keyboard_arrow_down' : 'keyboard_arrow_up'} label={open ? t('upload.collapse') : t('upload.expand')} onClick={() => setOpen(!open)} />
            {!active.length && <IconButton icon="close" label={t('common.close')} onClick={clearFinished} />}
          </header>
          {active.length > 0 && <WavyProgress value={total ? sent / total : 0} moving={running} label={title} />}
          <motion.div className="upload-list" animate={{ height: open ? 'auto' : 0 }} initial={false} transition={spring}>
            <ul>
              <AnimatePresence initial={false}>
                {[...items].sort((a, b) => rank(a) - rank(b)).slice(0, 60).map((u) => <UploadRow key={u.id} u={u} />)}
              </AnimatePresence>
            </ul>
          </motion.div>
        </motion.section>
      )}
    </AnimatePresence>
  )
}

const rank = (u: Upload) => ({ error: 0, running: 1, reconnecting: 1, paused: 2, waiting: 3, done: 4 })[u.state]

function UploadRow({ u }: { u: Upload }) {
  const { t, fmt, error } = useI18n()
  const text = {
    waiting: () => t('upload.waiting'), paused: () => t('upload.paused'), reconnecting: () => t('upload.reconnecting'), error: () => error(u.error),
    running: () => fmt.percent(u.size ? u.sent / u.size : 0), done: () => fmt.bytes(u.size),
  }[u.state]()
  return (
    <motion.li layout="position" initial={{ opacity: 0, x: 30 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: 30 }} transition={spring} className={u.state}>
      <FileIcon node={{ is_dir: false, mime: u.mime }} />
      <div><span translate="no">{u.name}</span><small>{text}</small></div>
      {u.state === 'done' ? <motion.span initial={{ scale: 0, rotate: -120 }} animate={{ scale: 1, rotate: 0 }} transition={{ type: 'spring', stiffness: 420, damping: 14 }}><Icon name="check_circle-fill" className="ok" /></motion.span> : (
        <>
          {u.state === 'running' && u.size > 0 && <IconButton icon="pause" size="small" label={t('upload.pause')} onClick={() => pauseUpload(u.id)} />}
          {u.state === 'paused' && <IconButton icon="play_arrow" size="small" label={t('upload.resume')} onClick={() => resumeUpload(u.id)} />}
          {u.state === 'error' && <IconButton icon="replay" size="small" label={t('common.retry')} onClick={() => resumeUpload(u.id)} />}
          <IconButton icon="close" size="small" label={t('upload.cancel')} onClick={() => cancelUpload(u.id)} />
        </>
      )}
      {(u.state === 'running' || u.state === 'reconnecting') && <i className="row-progress" style={{ transform: `scaleX(${u.size ? u.sent / u.size : 0})` }} />}
    </motion.li>
  )
}
