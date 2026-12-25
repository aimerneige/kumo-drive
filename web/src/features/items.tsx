import { AnimatePresence, motion } from 'motion/react'
import { memo, useState, type CSSProperties, type DragEvent, type MouseEvent, type ReactNode } from 'react'
import { useI18n, type I18n } from '../i18n'
import type { Node, Source } from '../lib/api'
import { kindIcon, kindLabel, kindOf } from '../lib/files'
import type { SortKey } from '../lib/store'
import { Checkbox, Icon, IconButton, ripple, spring } from '../ui/core'

export function sortNodes(nodes: Node[], sort: SortKey, desc: boolean, compare: I18n['compare']): Node[] {
  const dir = desc ? -1 : 1
  return [...nodes].sort((a, b) => {
    if (a.is_dir !== b.is_dir) return a.is_dir ? -1 : 1
    const by = sort === 'size' ? a.size - b.size : sort === 'modified' ? Date.parse(a.updated_at) - Date.parse(b.updated_at) : 0
    return dir * (by || compare(a.name, b.name))
  })
}

export function FileIcon({ node, size = 24 }: { node: Pick<Node, 'is_dir' | 'mime'>; size?: number }) {
  const k = kindOf(node)
  return <Icon name={kindIcon[k]} size={size} className={`kind k-${k}`} />
}

function Thumb({ node, source }: { node: Node; source: Source }) {
  const [state, setState] = useState<'wait' | 'ok' | 'bad'>('wait')
  if (!node.has_thumb || state === 'bad') return <span className="thumb-icon"><FileIcon node={node} size={56} /></span>
  return <img src={source.thumb(node)} alt="" loading="lazy" decoding="async" draggable={false} className={state === 'ok' ? 'in' : ''} onLoad={() => setState('ok')} onError={() => setState('bad')} />
}

export interface ItemHandlers {
  onOpen(n: Node): void
  onPick?(n: Node, e: { shift: boolean; toggle: boolean }): void
  onMenu?(n: Node, e: MouseEvent): void
  onDragStart?(n: Node, e: DragEvent): void
  onDragEnd?(): void
  /** Returns true if what is being dragged may go into this folder. */
  canDrop?(n: Node): boolean
  onDropInto?(n: Node, e: DragEvent): void
}

type ItemProps = ItemHandlers & {
  node: Node; index: number; source: Source; grid: boolean; selected: boolean; selecting: boolean; animateLayout: boolean; showOwner: boolean; trash: boolean
}

// One click opens. People used to double-clicking send a second click, which
// would land on whatever has just appeared, so one at the same spot is ignored.
let opened = { at: -Infinity, x: 0, y: 0 }
export const isSecondClick = (e: MouseEvent) =>
  performance.now() - opened.at < 500 && Math.hypot(e.clientX - opened.x, e.clientY - opened.y) < 8

const Item = memo(function Item({ node: n, index, source, grid, selected, selecting, animateLayout, showOwner, trash, ...on }: ItemProps) {
  const { t, fmt } = useI18n()
  const [over, setOver] = useState(false)
  const droppable = n.is_dir && on.canDrop
  const click = (e: MouseEvent) => {
    if (isSecondClick(e)) return
    const mod = e.ctrlKey || e.metaKey
    // Once something is selected, plain clicks extend the selection. Items in
    // the trash cannot be opened, so there a click always selects.
    if (on.onPick && (mod || e.shiftKey || selecting || trash)) return on.onPick(n, { shift: e.shiftKey, toggle: mod || !e.shiftKey })
    opened = { at: performance.now(), x: e.clientX, y: e.clientY }
    on.onOpen(n)
  }
  const check = on.onPick && <Checkbox checked={selected} label={t('files.select', { name: n.name })} onChange={() => on.onPick!(n, { shift: false, toggle: true })} />
  const more = on.onMenu && (
    <IconButton icon="more_vert" size="small" label={t('common.more')} onClick={(e) => { e.stopPropagation(); on.onMenu!(n, e) }}/>
  )
  const badges = (
    <span className="badges">
      {n.starred && <motion.span initial={{ scale: 0, rotate: -90 }} animate={{ scale: 1, rotate: 0 }} transition={{ type: 'spring', stiffness: 500, damping: 15 }}><Icon name="star-fill" size={16} className="star" /></motion.span>}
      {n.shared && <span title={t('files.isShared')}><Icon name="group-fill" size={16} /></span>}
    </span>
  )
  const name = <span className="name" title={n.name} translate="no">{n.name}</span>
  const when = trash && n.trashed_at ? n.trashed_at : n.updated_at
  return (
    <motion.div layout={animateLayout ? 'position' : false} exit={animateLayout ? { opacity: 0, scale: 0.8, transition: { duration: 0.16 } } : undefined} transition={spring}
      className={`item-wrap ${n.is_dir ? 'dir' : 'file'}`} style={{ '--i': Math.min(index, 24) } as CSSProperties}>
      <div role="row" aria-selected={selected} aria-label={n.name} tabIndex={0} data-id={n.id} draggable={!!on.onDragStart && n.can_remove && !trash}
        className={`item state ${grid ? (n.is_dir ? 'folder-card' : 'card') : 'line'} ${selected ? 'selected' : ''} ${over ? 'drop' : ''}`}
        onPointerDown={ripple} onClick={click}
        onKeyDown={(e) => {
          if (e.target !== e.currentTarget) return
          if (e.key === 'Enter') on.onOpen(n)
          else if (e.key === ' ') [e.preventDefault(), on.onPick?.(n, { shift: e.shiftKey, toggle: true })]
        }}
        onContextMenu={(e) => { if (on.onMenu) { e.preventDefault(); e.stopPropagation(); on.onMenu(n, e) } }}
        onDragStart={(e) => on.onDragStart?.(n, e)} onDragEnd={on.onDragEnd}
        onDragOver={(e) => { if (droppable && on.canDrop!(n)) { e.preventDefault(); e.stopPropagation(); setOver(true) } }}
        onDragLeave={() => setOver(false)}
        onDrop={(e) => { if (over) { e.preventDefault(); e.stopPropagation(); setOver(false); on.onDropInto!(n, e) } }}>
        {grid ? (
          n.is_dir ? (
            <><span className="lead" role="gridcell"><FileIcon node={n} />{check}</span>{name}{badges}{more}</>
          ) : (
            <>
              <div className="card-head" role="gridcell"><span className="lead"><FileIcon node={n} size={20} />{check}</span>{name}{more}</div>
              <div className="thumb"><Thumb node={n} source={source} /></div>
              <div className="card-foot"><span>{fmt.relative(when)}</span><span>{fmt.bytes(n.size)}</span>{badges}</div>
            </>
          )
        ) : (
          <>
            <span className="lead" role="gridcell"><FileIcon node={n} />{check}</span>
            <span className="cell-name" role="gridcell">{name}{badges}</span>
            {showOwner && <span className="cell owner" role="gridcell">{n.perm === 'own' ? t('files.me') : <span translate="no">{n.owner?.display_name}</span>}</span>}
            <span className="cell when" role="gridcell" title={fmt.dateTime(when)}>{fmt.relative(when)}</span>
            <span className="cell size" role="gridcell">{n.is_dir ? '—' : fmt.bytes(n.size)}</span>
            <span role="gridcell">{more}</span>
          </>
        )}
      </div>
      <span className="sr">{t(kindLabel(n))}</span>
    </motion.div>
  )
})

export function Items({ items, grid, selected, sort, desc, onSort, showOwner = false, trash = false, ...rest }: ItemHandlers & {
  items: Node[]; grid: boolean; source: Source; selected: ReadonlySet<string>; sort: SortKey; desc: boolean
  onSort(k: SortKey): void; showOwner?: boolean; trash?: boolean
}) {
  const { t } = useI18n()
  const animateLayout = items.length <= 150 // measuring thousands of boxes would stutter
  const row = (n: Node, i: number) => (
    <Item key={n.id} node={n} index={i} grid={grid} selected={selected.has(n.id)} selecting={selected.size > 0} animateLayout={animateLayout} showOwner={showOwner} trash={trash} {...rest} />
  )
  const wrap = (c: ReactNode[]) => <AnimatePresence initial={false} mode="popLayout">{c}</AnimatePresence>
  if (grid) {
    const dirs = items.filter((n) => n.is_dir)
    const files = items.filter((n) => !n.is_dir)
    return (
      <div role="grid" aria-multiselectable className={selected.size ? 'selecting' : ''}>
        {dirs.length > 0 && <><h3 className="section">{t('files.folders')}</h3><div className="grid dirs">{wrap(dirs.map(row))}</div></>}
        {files.length > 0 && <><h3 className="section">{t('files.files')}</h3><div className="grid files">{wrap(files.map((n, i) => row(n, i + dirs.length)))}</div></>}
      </div>
    )
  }
  const head = (k: SortKey, label: string, cls: string) => (
    <button type="button" className={`${cls} head-cell ${sort === k ? 'on' : ''}`} onClick={() => onSort(k)}>
      {label}{sort === k && <Icon name="arrow_upward" size={16} className={desc ? 'flip' : ''} />}
    </button>
  )
  return (
    <div role="grid" aria-multiselectable className={`list ${showOwner ? 'with-owner' : ''} ${selected.size ? 'selecting' : ''}`}>
      <div className="line list-head">
        <span />{head('name', t('files.name'), 'cell-name')}
        {showOwner && <span className="cell owner">{t('files.owner')}</span>}
        {head('modified', trash ? t('files.trashed') : t('files.modified'), 'cell when')}{head('size', t('files.size'), 'cell size')}<span />
      </div>
      {wrap(items.map(row))}
    </div>
  )
}
