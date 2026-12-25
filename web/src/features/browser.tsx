import { AnimatePresence, motion } from 'motion/react'
import { useEffect, useMemo, useRef, useState, type DragEvent, type MouseEvent } from 'react'
import { Link, useNavigate, useParams, useSearchParams } from 'react-router'
import { create } from 'zustand'
import { useI18n, type MessageKey } from '../i18n'
import { api, privateSource, startDownload, type Node } from '../lib/api'
import { kindLabel } from '../lib/files'
import { canWrite, queryClient, useBoot, useListing, useMe, type View } from '../lib/session'
import { usePrefs, type SortKey } from '../lib/store'
import { enqueue, fromDrop } from '../lib/uploads'
import { Button, Icon, IconButton, Loading, Segmented, spring, type IconName } from '../ui/core'
import { below, Menu, Sheet, type Anchor, type MenuItem } from '../ui/overlay'
import { MorphShape } from '../ui/shapes'
import { useDialog, useFileActions } from './dialogs'
import { FileIcon, Items, sortNodes } from './items'
import { Viewer } from './viewer'

/** The folder that New and Upload act on; the shell reads it. */
export const useHere = create<{ id: string; name: string; writable: boolean }>(() => ({ id: '', name: '', writable: true }))
/** Nodes being dragged, so navigation entries can accept them. */
export const useDrag = create<{ nodes: Node[] | null }>(() => ({ nodes: null }))

const EMPTY: Record<View, { icon: IconName; title: MessageKey; hint?: MessageKey }> = {
  folder: { icon: 'folder_open-fill', title: 'files.empty.folder', hint: 'files.empty.filesHint' },
  shared: { icon: 'group-fill', title: 'files.empty.shared', hint: 'files.empty.sharedHint' },
  recent: { icon: 'schedule-fill', title: 'files.empty.recent', hint: 'files.empty.recentHint' },
  starred: { icon: 'star-fill', title: 'files.empty.starred', hint: 'files.empty.starredHint' },
  trash: { icon: 'delete-fill', title: 'files.empty.trash' },
  search: { icon: 'search', title: 'files.empty.search', hint: 'files.empty.searchHint' },
}
const TYPES = ['', 'folder', 'image', 'video', 'audio', 'document', 'archive'] as const

export function Browser({ view }: { view: View }) {
  const { t, error, compare } = useI18n()
  const me = useMe()
  const { site } = useBoot()
  const { id = '' } = useParams()
  const [params, setParams] = useSearchParams()
  const navigate = useNavigate()
  const prefs = usePrefs()
  const open = useDialog((s) => s.open)
  const act = useFileActions()
  const query = params.get('q') ?? ''
  const type = params.get('type') ?? ''
  const q = useListing(view, view === 'folder' ? id && `id=${id}` : view === 'search' ? new URLSearchParams({ q: query, type }).toString() : '')

  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set())
  const anchor = useRef<string | null>(null)
  const [menu, setMenu] = useState<{ at: Anchor; nodes: Node[] } | null>(null)
  const [sortAt, setSortAt] = useState<Anchor | null>(null)
  const [detail, setDetail] = useState<Node | null>(null)
  const drag = useDrag((s) => s.nodes)

  // Recent and Trash have their own natural order until a column is chosen.
  const natural = view === 'recent'
  const items = useMemo(() => {
    const all = q.data?.items ?? []
    return natural ? all : sortNodes(all, prefs.sort, prefs.desc, compare)
  }, [q.data, prefs.sort, prefs.desc, compare, natural])
  const sel = items.filter((n) => selected.has(n.id))
  const path = q.data?.path ?? []
  const here = path[path.length - 1]
  const writable = canWrite(me) && view === 'folder' && (!here || here.perm !== 'read')
  const title = view === 'folder' ? (here?.name ?? t('nav.files')) : view === 'search' ? (query ? t('nav.searchTitle', { query }) : t('nav.searchAll')) : t(`nav.${view}`)

  useEffect(() => useHere.setState({ id: writable ? id : '', name: writable ? title : t('nav.files'), writable: canWrite(me) && (view !== 'folder' || writable) }), [id, title, writable, me, view, t])
  useEffect(() => setSelected(new Set()), [view, id, query, type])
  // Forget items that are gone, or an invisible selection would capture clicks.
  useEffect(() => setSelected((s) => {
    const left = items.filter((n) => s.has(n.id)).map((n) => n.id)
    return left.length === s.size ? s : new Set(left)
  }), [items])
  useEffect(() => { document.title = title }, [title])

  const preview = params.get('preview')
  const files = items.filter((n) => !n.is_dir)
  const show = (n: Node | null, replace = false) => setParams((p) => { n ? p.set('preview', n.id) : p.delete('preview'); return p }, { replace })
  const openNode = (n: Node) => {
    if (view === 'trash') return
    if (n.is_dir) return navigate(`/folder/${n.id}`)
    api('POST', `/nodes/${n.id}/open`).then(() => queryClient.invalidateQueries({ queryKey: ['list', 'recent'] }), () => {})
    show(n)
  }

  const pick = (n: Node, { shift, toggle }: { shift: boolean; toggle: boolean }) => {
    if (shift && anchor.current) {
      const [a, b] = [items.findIndex((i) => i.id === anchor.current), items.findIndex((i) => i.id === n.id)].sort((x, y) => x - y)
      if (a >= 0) return setSelected(new Set([...(toggle ? selected : []), ...items.slice(a, b + 1).map((i) => i.id)]))
    }
    anchor.current = n.id
    const next = new Set(toggle ? selected : [])
    if (toggle && selected.has(n.id)) next.delete(n.id)
    else next.add(n.id)
    setSelected(next)
  }

  const download = (nodes: Node[]) =>
    startDownload(nodes.length === 1 && !nodes[0].is_dir ? privateSource.content(nodes[0].id, true) : `/api/zip?ids=${nodes.map((n) => n.id).join(',')}`)

  function actions(nodes: Node[]): (MenuItem & { bar?: boolean })[] {
    const one = nodes.length === 1 ? nodes[0] : null
    if (!nodes.length) return []
    if (view === 'trash')
      return [
        { label: t('files.restore'), icon: 'restore_from_trash', bar: true, onSelect: () => act.restore.mutate(nodes.map((n) => n.id)) },
        { label: t('files.deleteForever'), icon: 'delete_forever', danger: true, bar: true, onSelect: () => open({ type: 'purge', nodes }) },
      ]
    const w = nodes.every((n) => n.perm !== 'read')
    const rm = nodes.every((n) => n.can_remove)
    const starred = nodes.every((n) => n.starred)
    const list: (MenuItem & { bar?: boolean } | false | null)[] = [
      one && { label: one.is_dir ? t('files.open') : t('files.preview'), icon: one.is_dir ? 'folder_open-fill' : 'visibility', onSelect: () => openNode(one) },
      { label: t('files.download'), icon: 'download', bar: true, onSelect: () => download(nodes) },
      one?.perm === 'own' && { label: t('files.share'), icon: 'person_add', bar: true, onSelect: () => open({ type: 'share', node: one }) },
      w && one && { label: t('files.rename'), icon: 'edit', divider: true, onSelect: () => open({ type: 'rename', node: one }) },
      rm && { label: t('files.move'), icon: 'drive_file_move', bar: true, onSelect: () => open({ type: 'move', nodes }) },
      canWrite(me) && { label: t('files.copyTo'), icon: 'content_copy', onSelect: () => open({ type: 'copy', nodes }) },
      { label: starred ? t('files.unstar') : t('files.star'), icon: starred ? 'star-fill' : 'star', onSelect: () => act.star.mutate({ nodes, on: !starred }) },
      one && { label: t('files.details'), icon: 'info', onSelect: () => setDetail(one) },
      view === 'shared' && { label: t('files.leaveShare'), icon: 'close', divider: true, onSelect: () => act.leave.mutate(nodes) },
      rm && { label: t('files.trash'), icon: 'delete', danger: true, divider: true, bar: true, onSelect: () => act.trash.mutate(nodes) },
    ]
    return list.filter((x) => !!x)
  }

  const onMenu = (n: Node, e: MouseEvent) => {
    const nodes = selected.has(n.id) ? sel : [n]
    setMenu({ at: e.type === 'click' ? below(e.currentTarget, 'end') : { x: e.clientX, y: e.clientY }, nodes })
  }

  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (document.querySelector('[data-modal]') || (e.target as Element).matches?.('input, textarea, select')) return
      const mod = e.ctrlKey || e.metaKey
      // Without a selection, shortcuts act on the focused item.
      const focused = (document.activeElement as HTMLElement | null)?.dataset.id
      const on = sel.length ? sel : items.filter((n) => n.id === focused)
      if (e.key === 'Escape') setSelected(new Set())
      else if (mod && e.key === 'a') [e.preventDefault(), setSelected(new Set(items.map((i) => i.id)))]
      else if (on.length && e.key === 'Delete') {
        if (view === 'trash') open({ type: 'purge', nodes: on })
        else if (on.every((n) => n.can_remove)) act.trash.mutate(on)
      } else if (on.length === 1 && e.key === 'F2' && on[0].perm !== 'read' && view !== 'trash') open({ type: 'rename', node: on[0] })
      else if (e.key.startsWith('Arrow') && (e.target as Element).matches?.('.item, body')) {
        const all = [...document.querySelectorAll<HTMLElement>('.items .item')]
        const cur = document.activeElement as HTMLElement
        const i = all.indexOf(cur)
        if (!all.length) return
        e.preventDefault()
        if (i < 0) return all[0].focus()
        const r = cur.getBoundingClientRect()
        const rtl = document.documentElement.dir === 'rtl'
        const step = { ArrowLeft: rtl ? 1 : -1, ArrowRight: rtl ? -1 : 1 }[e.key]
        const to = step ? all[i + step] : nearest(all, r, e.key === 'ArrowDown')
        to?.focus()
      }
    }
    addEventListener('keydown', key)
    return () => removeEventListener('keydown', key)
  })

  // ---- drag to move ----
  const ghost = useRef<HTMLDivElement>(null)
  const startDrag = (n: Node, e: DragEvent) => {
    const nodes = selected.has(n.id) ? sel : [n]
    if (!nodes.every((x) => x.can_remove)) return e.preventDefault()
    e.dataTransfer.effectAllowed = 'move'
    e.dataTransfer.setData('application/x-kumo', '1')
    ghost.current!.textContent = nodes.length === 1 ? n.name : t('files.dragging', { count: nodes.length })
    e.dataTransfer.setDragImage(ghost.current!, -12, -12)
    setTimeout(() => useDrag.setState({ nodes }))
  }
  const canDrop = (n: Node) => !!drag && n.perm !== 'read' && !drag.some((d) => d.id === n.id)
  const dropInto = (n: { id: string; name: string }) => {
    if (drag) act.move.mutate({ nodes: drag, to: n.id, folder: n.name })
    useDrag.setState({ nodes: null })
    setSelected(new Set())
  }

  const onSort = (k: SortKey) => prefs.set(k === prefs.sort ? { desc: !prefs.desc } : { sort: k, desc: k !== 'name' })
  const empty = view === 'folder' && !id ? { ...EMPTY.folder, title: 'files.empty.files' as MessageKey } : EMPTY[view]
  const hint = view === 'folder' && !writable ? undefined : empty.hint

  return (
    <DropZone enabled={writable} folder={title} parentId={id}>
      <div className="browser">
        <div className="toolbar">
          <AnimatePresence mode="popLayout" initial={false}>
            {sel.length > 0 ? (
              <motion.div key="sel" className="selbar" initial={{ opacity: 0, y: -16, scale: 0.96 }} animate={{ opacity: 1, y: 0, scale: 1 }} exit={{ opacity: 0, y: -16 }} transition={spring}>
                <IconButton icon="close" label={t('files.clearSelection')} onClick={() => setSelected(new Set())} />
                <b>{t('files.selected', { count: sel.length })}</b>
                <span className="grow" />
                {actions(sel).filter((a) => a.bar).map((a) => <IconButton key={a.label} icon={a.icon!} label={a.label} onClick={a.onSelect} />)}
                <IconButton icon="more_vert" label={t('common.more')} onClick={(e) => setMenu({ at: below(e.currentTarget, 'end'), nodes: sel })} />
              </motion.div>
            ) : (
              <motion.div key="path" className="crumbs" initial={{ opacity: 0, y: 16 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: 16 }} transition={spring}>
                {view === 'folder' ? <Crumbs path={path} drag={drag} onDrop={dropInto} mine={!path[0] || path[0].perm === 'own'} /> : <h1>{title}</h1>}
              </motion.div>
            )}
          </AnimatePresence>
          <div className="tools">
            {view === 'trash' && items.length > 0 && canWrite(me) && <Button icon="delete_forever" onClick={() => open({ type: 'emptyTrash' })}>{t('files.emptyTrash')}</Button>}
            {!natural && <IconButton icon={prefs.desc ? 'arrow_downward' : 'arrow_upward'} label={t('files.sort')} onClick={(e) => setSortAt(below(e.currentTarget, 'end'))} />}
            <Segmented label={t('files.listView')} value={prefs.view} onChange={(v) => prefs.set({ view: v })}
              options={[{ value: 'list', icon: 'view_list', label: t('files.listView'), iconOnly: true }, { value: 'grid', icon: 'grid_view', label: t('files.gridView'), iconOnly: true }]} />
          </div>
        </div>
        {view === 'search' && (
          <div className="chips">
            {TYPES.filter(Boolean).map((k) => (
              <button key={k} type="button" aria-pressed={type === k} className="chip state" onClick={() => setParams((p) => { type === k ? p.delete('type') : p.set('type', k); return p }, { replace: true })}>
                {type === k && <motion.span initial={{ width: 0 }} animate={{ width: 18 }}><Icon name="check" size={18} /></motion.span>}{t(`files.kind.${k as 'image'}`)}
              </button>
            ))}
          </div>
        )}
        {view === 'trash' && site.trash_retention_days > 0 && <p className="notice">{t('files.trashNotice', { days: site.trash_retention_days })}</p>}
        <div className="split">
          <div className="items" onClick={(e) => !(e.target as Element).closest('.item, button') && setSelected(new Set())}
            onContextMenu={(e) => { if (writable && !(e.target as Element).closest('.item')) { e.preventDefault(); setMenu({ at: { x: e.clientX, y: e.clientY }, nodes: [] }) } }}>
            <motion.div key={`${view}/${id}/${prefs.view}/${q.isSuccess}`} className="page" initial={{ opacity: 0, x: view === 'folder' && id ? 24 : 0, y: view === 'folder' && id ? 0 : 12 }} animate={{ opacity: 1, x: 0, y: 0 }} transition={spring}>
              {q.isPending ? <Loading /> : q.error ? (
                <Empty icon="error-fill" title={error(q.error)}><Button variant="tonal" icon="replay" onClick={() => q.refetch()}>{t('common.retry')}</Button></Empty>
              ) : items.length === 0 ? <Empty icon={empty.icon} title={t(empty.title as 'files.empty.folder')} hint={hint && t(hint as 'files.empty.filesHint')} /> : (
                <Items items={items} grid={prefs.view === 'grid'} source={privateSource} selected={selected} sort={natural ? 'modified' : prefs.sort} desc={natural || prefs.desc} onSort={natural ? () => {} : onSort}
                  showOwner={view !== 'trash'} trash={view === 'trash'} onOpen={openNode} onPick={pick} onMenu={onMenu} onDragStart={startDrag} onDragEnd={() => useDrag.setState({ nodes: null })} canDrop={canDrop} onDropInto={dropInto} />
              )}
            </motion.div>
          </div>
          <Sheet open={!!detail} title={t('files.details')} onClose={() => setDetail(null)}>{detail && <Details node={items.find((n) => n.id === detail.id) ?? detail} />}</Sheet>
        </div>
      </div>
      <div ref={ghost} className="drag-ghost" aria-hidden />
      <Menu anchor={menu?.at ?? null} onClose={() => setMenu(null)} items={menu?.nodes.length ? actions(menu.nodes) : [
        { label: t('nav.newFolder'), icon: 'create_new_folder', onSelect: () => open({ type: 'newFolder', parentId: id }) },
        { label: t('files.selectAll'), icon: 'check', onSelect: () => setSelected(new Set(items.map((i) => i.id))) },
      ]} />
      <Menu anchor={sortAt} onClose={() => setSortAt(null)} items={[
        ...(['name', 'modified', 'size'] as const).map((k) => ({ label: t(`files.${k}`), checked: prefs.sort === k, onSelect: () => prefs.set({ sort: k }) })),
        { label: t('files.ascending'), checked: !prefs.desc, divider: true, onSelect: () => prefs.set({ desc: false }) },
        { label: t('files.descending'), checked: prefs.desc, onSelect: () => prefs.set({ desc: true }) },
      ]} />
      <Viewer node={files.find((n) => n.id === preview)} nodes={files} source={privateSource} onGo={(n) => show(n, true)} onClose={() => show(null, true)} />
    </DropZone>
  )
}

/** The closest item in the next visual row, for up and down arrows. */
function nearest(all: HTMLElement[], from: DOMRect, down: boolean) {
  let best: HTMLElement | undefined
  let cost = Infinity
  for (const el of all) {
    const r = el.getBoundingClientRect()
    const dy = down ? r.top - from.top : from.top - r.top
    if (dy < 4) continue
    const c = dy * 3 + Math.abs(r.left - from.left)
    if (c < cost) [best, cost] = [el, c]
  }
  return best
}

export function Empty({ icon, title, hint, children }: { icon: IconName; title: string; hint?: string; children?: React.ReactNode }) {
  return (
    <div className="empty">
      <MorphShape size={168} className="empty-shape" period={2.6}><Icon name={icon} size={72} /></MorphShape>
      <h2>{title}</h2>
      {hint && <p className="muted">{hint}</p>}
      {children}
    </div>
  )
}

function Crumbs({ path, drag, onDrop, mine }: { path: Node[]; drag: Node[] | null; mine: boolean; onDrop(n: { id: string; name: string }): void }) {
  const { t } = useI18n()
  const [over, setOver] = useState<string | null>(null)
  const root = mine ? { id: '', name: t('nav.files'), to: '/files' } : { id: null, name: t('nav.shared'), to: '/shared' }
  const all = [root, ...path.map((n) => ({ id: n.id, name: n.name, to: `/folder/${n.id}` }))]
  const shown = all.length > 4 ? [all[0], null, ...all.slice(-2)] : all
  return (
    <nav className="crumb-row">
      <AnimatePresence mode="popLayout" initial={false}>
        {shown.map((c, i) => c === null ? <span key="gap" className="muted">…</span> : (
          <motion.span key={c.to} layout="position" className="crumb" initial={{ opacity: 0, x: -16 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: 16 }} transition={spring}>
            {i > 0 && <Icon name="chevron_right" className="muted flip-rtl" />}
            {i === shown.length - 1 ? <h1 title={c.name} translate={i ? 'no' : undefined}>{c.name}</h1> : (
              <Link to={c.to} translate={i ? 'no' : undefined} className={`state ${over === c.to ? 'drop' : ''}`} draggable={false}
                onDragOver={(e) => { if (drag && c.id !== null) { e.preventDefault(); setOver(c.to) } }} onDragLeave={() => setOver(null)}
                onDrop={(e) => { e.preventDefault(); setOver(null); onDrop({ id: c.id!, name: c.name }) }}>{c.name}</Link>
            )}
          </motion.span>
        ))}
      </AnimatePresence>
    </nav>
  )
}

function Details({ node: n }: { node: Node }) {
  const { t, fmt } = useI18n()
  const rows: [string, React.ReactNode][] = [
    [t('files.type'), t(kindLabel(n))],
    ...(n.is_dir ? [] : [[t('files.size'), fmt.bytes(n.size)] as [string, string]]),
    [t('files.owner'), n.perm === 'own' ? t('files.me') : <span translate="no">{n.owner?.display_name}</span>],
    [t('files.modified'), fmt.dateTime(n.updated_at)],
    [t('files.created'), fmt.dateTime(n.created_at)],
  ]
  return (
    <motion.div key={n.id} initial={{ opacity: 0, y: 12 }} animate={{ opacity: 1, y: 0 }} transition={spring}>
      <div className="detail-thumb">{n.has_thumb ? <img src={privateSource.thumb(n)} alt="" /> : <FileIcon node={n} size={72} />}</div>
      <h3 className="detail-name" translate="no">{n.name}</h3>
      <dl>{rows.map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}</dl>
    </motion.div>
  )
}

function DropZone({ enabled, folder, parentId, children }: { enabled: boolean; folder: string; parentId: string; children: React.ReactNode }) {
  const { t } = useI18n()
  const [over, setOver] = useState(false)
  const depth = useRef(0)
  const isFiles = (e: DragEvent) => enabled && e.dataTransfer.types.includes('Files')
  return (
    <div className="dropzone" onDragEnter={(e) => { if (isFiles(e)) { depth.current++; setOver(true) } }}
      onDragLeave={(e) => { if (isFiles(e) && --depth.current <= 0) { depth.current = 0; setOver(false) } }}
      onDragOver={(e) => { if (isFiles(e)) e.preventDefault() }}
      onDrop={(e) => {
        depth.current = 0
        setOver(false)
        if (!isFiles(e)) return
        e.preventDefault()
        void fromDrop(e.dataTransfer).then((f) => enqueue(f, parentId, folder))
      }}>
      {children}
      <AnimatePresence>
        {over && (
          <motion.div className="drop-overlay" initial={{ opacity: 0, scale: 0.97 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0, scale: 0.97 }} transition={spring}>
            <MorphShape size={140} className="drop-shape" period={0.8}><Icon name="upload" size={56} /></MorphShape>
            <h2>{t('files.dropHere', { folder })}</h2>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
}
