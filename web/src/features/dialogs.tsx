import { useQuery } from '@tanstack/react-query'
import { AnimatePresence, motion } from 'motion/react'
import { useDeferredValue, useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import { create } from 'zustand'
import { useI18n } from '../i18n'
import { api, type Node, type Person, type PublicLink, type SharedBelow, type Sharing } from '../lib/api'
import { refreshFiles, useAct, useBoot, useListing, useMe } from '../lib/session'
import { notify } from '../lib/store'
import { useUploads } from '../lib/uploads'
import { Avatar, Button, Icon, IconButton, Loading, ripple, Select, spring, TextField } from '../ui/core'
import { ConfirmDialog, Dialog } from '../ui/overlay'
import { PasswordField } from './auth'

export type DialogState =
  | { type: 'newFolder'; parentId: string }
  | { type: 'rename'; node: Node }
  | { type: 'move' | 'copy'; nodes: Node[] }
  | { type: 'share'; node: Node }
  | { type: 'purge'; nodes: Node[] }
  | { type: 'emptyTrash' }

export const useDialog = create<{ now: DialogState | null; open(d: DialogState): void; close(): void }>((set) => ({
  now: null, open: (now) => set({ now }), close: () => set({ now: null }),
}))

const ids = (nodes: Node[]) => nodes.map((n) => n.id)

/** Remembers the last value so a dialog keeps its content while it closes. */
function useLast<T>(v: T | null | undefined | false): T | null {
  const ref = useRef<T | null>(null)
  if (v) ref.current = v
  return ref.current
}

export function DialogHost() {
  const { now, close } = useDialog()
  const naming = now?.type === 'newFolder' || now?.type === 'rename' ? now : null
  const picking = now?.type === 'move' || now?.type === 'copy' ? now : null
  const sharing = now?.type === 'share' ? now : null
  return (
    <>
      <NameDialog now={naming} close={close} />
      <PickDialog now={picking} close={close} />
      <ShareDialog now={sharing} close={close} />
      <PurgeDialogs now={now} close={close} />
      <ConflictDialog />
    </>
  )
}

function NameDialog({ now, close }: { now: Extract<DialogState, { type: 'newFolder' | 'rename' }> | null; close(): void }) {
  const { t, error } = useI18n()
  const last = useLast(now)
  const input = useRef<HTMLDivElement>(null)
  const [name, setName] = useState('')
  const act = useAct((n: string) => last!.type === 'rename' ? api('PATCH', `/nodes/${last!.node.id}`, { name: n }) : api('POST', '/folders', { parent_id: last!.parentId, name: n }),
    { quiet: true, done: close })
  useEffect(() => {
    if (!now) return
    act.reset()
    const initial = now.type === 'rename' ? now.node.name : t('files.untitled')
    setName(initial)
    requestAnimationFrame(() => {
      const el = input.current?.querySelector('input')
      const dot = initial.lastIndexOf('.')
      el?.focus()
      el?.setSelectionRange(0, now.type === 'rename' && !now.node.is_dir && dot > 0 ? dot : initial.length) // leave the extension
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [now])
  const renaming = last?.type === 'rename'
  return (
    <Dialog open={!!now} title={renaming ? t('files.rename') : t('nav.newFolder')} onClose={close} onSubmit={() => name.trim() && act.mutate(name)}
      actions={<><Button onClick={close}>{t('common.cancel')}</Button><Button variant="filled" type="submit" disabled={!name.trim()} busy={act.isPending}>{renaming ? t('files.rename') : t('common.create')}</Button></>}>
      <div ref={input}><TextField label={renaming ? t('files.name') : t('files.folderName')} value={name} onChange={(e) => setName(e.target.value)} error={act.error ? error(act.error) : undefined} autoComplete="off" /></div>
    </Dialog>
  )
}

function PickDialog({ now, close }: { now: Extract<DialogState, { type: 'move' | 'copy' }> | null; close(): void }) {
  const { t, compare } = useI18n()
  const last = useLast(now)
  const [at, setAt] = useState('')
  const [dir, setDir] = useState(1)
  const start = now?.nodes[0]?.parent_id ?? ''
  useEffect(() => { if (now) setAt(start) }, [now, start])
  const q = useListing('folder', at && `id=${at}`)
  const path = at ? (q.data?.path ?? []) : []
  const moving = new Set(last?.type === 'move' ? ids(last.nodes) : [])
  const dirs = (q.data?.items ?? []).filter((n) => n.is_dir).sort((a, b) => compare(a.name, b.name))
  const here = path.length ? path[path.length - 1] : null
  const folder = here?.name ?? t('nav.files')
  const act = useAct(() => api('POST', `/batch/${last!.type}`, { ids: ids(last!.nodes), parent_id: at }), {
    done() {
      const p = { count: last!.nodes.length, folder }
      notify(last!.type === 'move' ? { key: 'files.moved', params: p } : { key: 'files.copied', params: p })
      close()
    },
  })
  const enter = (id: string, d: number) => [setDir(d), setAt(id)]
  const count = last?.nodes.length ?? 0
  const same = last?.type === 'move' && last.nodes.every((n) => n.parent_id === at)
  return (
    <Dialog open={!!now} onClose={close} onSubmit={() => act.mutate()} title={last?.type === 'copy' ? t('files.copyTitle', { count }) : t('files.moveTitle', { count })}
      actions={<><Button onClick={close}>{t('common.cancel')}</Button>
        <Button variant="filled" type="submit" busy={act.isPending} disabled={same || !q.data || here?.perm === 'read'}>{last?.type === 'copy' ? t('files.copyHere') : t('files.moveHere')}</Button></>}>
      <div className="picker-bar">
        <IconButton icon="arrow_back" label={t('common.back')} disabled={!at} onClick={() => enter(path[path.length - 2]?.id ?? '', -1)} />
        <b>{here ? <span translate="no">{here.name}</span> : t('nav.files')}</b>
      </div>
      <div className="picker">
        <AnimatePresence mode="popLayout" initial={false} custom={dir}>
          <motion.div key={at} custom={dir} variants={{ in: (d: number) => ({ x: d * 60, opacity: 0 }), on: { x: 0, opacity: 1 }, out: (d: number) => ({ x: d * -60, opacity: 0 }) }} initial="in" animate="on" exit="out" transition={spring}>
            {q.isPending ? <Loading size={40} /> : dirs.length === 0 ? <p className="muted center-text">{t('files.noSubfolders')}</p> : dirs.map((n) => (
              <button key={n.id} type="button" className="pick-row state" disabled={moving.has(n.id)} onPointerDown={ripple} onClick={() => enter(n.id, 1)}>
                <Icon name="folder-fill" className="kind k-folder" /><span translate="no">{n.name}</span><Icon name="chevron_right" className="flip-rtl" />
              </button>
            ))}
          </motion.div>
        </AnimatePresence>
      </div>
    </Dialog>
  )
}

function PurgeDialogs({ now, close }: { now: DialogState | null; close(): void }) {
  const { t } = useI18n()
  const purging = useLast(now?.type === 'purge' && now)
  const purge = useAct(() => api('POST', '/batch/purge', { ids: ids(purging!.nodes) }), { done: close })
  const empty = useAct(() => api('POST', '/trash/empty'), { done: close })
  return (
    <>
      <ConfirmDialog open={now?.type === 'purge'} title={t('files.purgeTitle')} body={t('files.purgeBody', { count: purging?.nodes.length ?? 0 })} action={t('files.deleteForever')} busy={purge.isPending} onConfirm={() => purge.mutate()} onClose={close} />
      <ConfirmDialog open={now?.type === 'emptyTrash'} title={t('files.emptyTrash')} body={t('files.emptyTrashBody')} action={t('files.emptyTrash')} busy={empty.isPending} onConfirm={() => empty.mutate()} onClose={close} />
    </>
  )
}

function ConflictDialog() {
  const { t } = useI18n()
  const now = useUploads((s) => s.conflict)
  const c = useLast(now)
  const pick = (v: Parameters<NonNullable<typeof c>['resolve']>[0]) => () => c!.resolve(v)
  return (
    <Dialog open={!!now} title={t('upload.conflictTitle', { count: c?.names.length ?? 0 })} onClose={pick('cancel')} onSubmit={pick('keep')}
      actions={<><Button onClick={pick('skip')}>{t('upload.skip')}</Button><Button onClick={pick('replace')}>{t('upload.replace')}</Button><Button variant="filled" type="submit" data-autofocus>{t('upload.keepBoth')}</Button></>}>
      <p>{t('upload.conflictBody', { folder: c?.folder ?? '' })}</p>
      <ul className="names">
        {c?.names.slice(0, 5).map((n) => <li key={n} translate="no">{n}</li>)}
        {(c?.names.length ?? 0) > 5 && <li className="muted">{t('upload.conflictMore', { count: c!.names.length - 5 })}</li>}
      </ul>
    </Dialog>
  )
}

// ---- sharing ----

const sharePath = (l: PublicLink) => `${location.origin}/s/${l.token}`

async function copyText(text: string) {
  try {
    await navigator.clipboard.writeText(text)
  } catch { // plain HTTP has no clipboard API
    const el = document.createElement('textarea')
    el.value = text
    ;(document.querySelector('[data-modal]') ?? document.body).append(el)
    el.select()
    document.execCommand('copy')
    el.remove()
  }
  notify({ key: 'common.copied' })
}

function ShareDialog({ now, close }: { now: Extract<DialogState, { type: 'share' }> | null; close(): void }) {
  const { t } = useI18n()
  const node = useLast(now)?.node
  return (
    <Dialog wide open={!!now} title={t('share.title', { name: node?.name ?? '' })} onClose={close} actions={<Button variant="filled" onClick={close}>{t('common.done')}</Button>}>
      {node && <ShareBody node={node} />}
    </Dialog>
  )
}

function ShareBody({ node }: { node: Node }) {
  const { t, fmt } = useI18n()
  const { site } = useBoot()
  const base = `/nodes/${node.id}`
  const key = ['sharing', node.id]
  const q = useQuery({ queryKey: key, queryFn: () => api<Sharing>('GET', `${base}/sharing`) })
  const refresh = [key, ['list']]
  const set = useAct((v: { id: number; can_write: boolean }) => api('PUT', `${base}/shares/${v.id}`, { can_write: v.can_write }), { refresh })
  const drop = useAct((id: number) => api('DELETE', `${base}/shares/${id}`), { refresh })
  const [form, setForm] = useState<{ password: string; days: string } | null>(null)
  const link = useAct((f: { password: string; days: string }) =>
    api<PublicLink>('POST', `${base}/links`, { password: f.password, expires_at: f.days ? new Date(Date.now() + Number(f.days) * 864e5).toISOString() : null }),
    { refresh, done: (l) => { setForm(null); void copyText(sharePath(l)) } })
  const unlink = useAct((id: string) => api('DELETE', `/links/${id}`), { refresh })
  const dropBelow = useAct((b: SharedBelow) => api('DELETE', b.user ? `/nodes/${b.node_id}/shares/${b.user.id}` : `/links/${b.link_id}`), { refresh })
  if (!q.data) return <Loading size={40} />
  const { owner, shares, links, below } = q.data
  return (
    <div className="share">
      <PeopleSearch exclude={new Set([owner.id, ...shares.filter((s) => !s.inherited).map((s) => s.user.id)])} onPick={(p) => set.mutate({ id: p.id, can_write: false })} />
      <h3>{t('share.peopleWithAccess')}</h3>
      <div className="people">
        <PersonRow p={owner}><span className="muted">{t('share.owner')}</span></PersonRow>
        <AnimatePresence initial={false}>
          {shares.map((s) => (
            <motion.div key={`${s.user.id}${s.inherited}`} layout initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: 'auto' }} exit={{ opacity: 0, height: 0 }} transition={spring}>
              <PersonRow p={s.user} note={s.inherited ? t('share.inherited') : undefined}>
                {s.inherited || s.role === 'viewer'
                  ? <span className="muted" title={s.role === 'viewer' ? t('share.viewerOnly') : undefined}>{s.can_write ? t('share.canEdit') : t('share.canView')}</span>
                  : <Select label="" value={s.can_write ? 'w' : 'r'} options={[{ value: 'r', label: t('share.canView') }, { value: 'w', label: t('share.canEdit') }]} onChange={(v) => set.mutate({ id: s.user.id, can_write: v === 'w' })} />}
                {!s.inherited && <IconButton icon="close" size="small" label={t('share.remove')} onClick={() => drop.mutate(s.user.id)} />}
              </PersonRow>
            </motion.div>
          ))}
        </AnimatePresence>
      </div>
      <h3>{t('share.links')}</h3>
      <p className="muted small">{site.allow_public_links ? t('share.linksHint') : t('share.linksOff')}</p>
      <AnimatePresence initial={false}>
        {links.map((l) => {
          const dead = !!l.expires_at && Date.parse(l.expires_at) < Date.now()
          return (
            <motion.div key={l.id} layout className="link-row" initial={{ opacity: 0, scale: 0.9 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0, scale: 0.9 }} transition={spring}>
              <Icon name={l.has_password ? 'lock' : 'link'} />
              <div><code translate="no">{sharePath(l)}</code>
                <small className="muted">{[l.has_password && t('share.protected'), l.expires_at && (dead ? t('share.expired') : t('share.expiresOn', { date: fmt.dateTime(l.expires_at) })), t('share.visits', { count: l.visits })].filter(Boolean).join(' · ')}</small></div>
              <IconButton icon="content_copy" size="small" label={t('share.copyLink')} onClick={() => copyText(sharePath(l))} />
              <IconButton icon="delete" size="small" label={t('share.deleteLink')} onClick={() => unlink.mutate(l.id)} />
            </motion.div>
          )
        })}
      </AnimatePresence>
      {site.allow_public_links && (form ? (
        <motion.div className="link-form" initial={{ opacity: 0, y: -8 }} animate={{ opacity: 1, y: 0 }} transition={spring}>
          <PasswordField label={t('share.password')} value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} autoComplete="new-password" />
          <Select label={t('share.expires')} value={form.days} onChange={(days) => setForm({ ...form, days })}
            options={[{ value: '', label: t('share.never') }, ...[1, 7, 30, 90].map((d) => ({ value: String(d), label: t('share.days', { count: d }) }))]} />
          <Button variant="tonal" icon="link" busy={link.isPending} onClick={() => link.mutate(form)}>{t('share.createLink')}</Button>
        </motion.div>
      ) : <Button variant="tonal" icon="link" onClick={() => setForm({ password: '', days: '' })}>{t('share.createLink')}</Button>)}
      {below.length > 0 && <>
        <h3>{t('share.below')}</h3>
        <p className="muted small">{t('share.belowHint')}</p>
        {below.map((b) => (
          <div key={b.node_id + (b.link_id ?? b.user?.id)} className="link-row">
            <Icon name={b.user ? 'group-fill' : 'link'} />
            <div><b translate="no">{b.node_name}</b><small className="muted">{b.user ? <span translate="no">{b.user.display_name}</span> : t('share.publicLink')}</small></div>
            <IconButton icon="delete" size="small" label={b.user ? t('share.remove') : t('share.deleteLink')} onClick={() => dropBelow.mutate(b)} />
          </div>
        ))}
      </>}
    </div>
  )
}

function PersonRow({ p, note, children }: { p: Person; note?: string; children: React.ReactNode }) {
  const me = useMe()
  const { t } = useI18n()
  return (
    <div className="person">
      <Avatar name={p.display_name} id={p.id} size={40} />
      <div><b translate="no">{p.display_name}</b>{p.id === me.id && <span className="muted"> ({t('files.me')})</span>}<small className="muted">{note ?? <span translate="no">{p.username}</span>}</small></div>
      {children}
    </div>
  )
}

function PeopleSearch({ exclude, onPick }: { exclude: Set<number>; onPick(p: Person): void }) {
  const { t } = useI18n()
  const [q, setQ] = useState('')
  const term = useDeferredValue(q.trim())
  const res = useQuery({ queryKey: ['people', term], queryFn: () => api<Person[]>('GET', `/people?q=${encodeURIComponent(term)}`), enabled: !!term, placeholderData: (p) => p })
  const found = (res.data ?? []).filter((p) => !exclude.has(p.id)).slice(0, 6)
  const pick = (p: Person) => [onPick(p), setQ('')]
  return (
    <div className="people-search">
      <TextField label={t('share.addPeople')} value={q} onChange={(e) => setQ(e.target.value)} autoComplete="off" data-autofocus trailing={<Icon name="person_add" />}
        onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); if (term && found[0]) pick(found[0]) } }} />
      {term && res.data && (
        <motion.div className="people-results" initial={{ opacity: 0, y: -8 }} animate={{ opacity: 1, y: 0 }} transition={spring}>
          {found.length === 0 && <p className="muted">{t('share.noPeople')}</p>}
          {found.map((p) => (
            <button key={p.id} type="button" className="pick-row state" onPointerDown={ripple} onClick={() => pick(p)}>
              <Avatar name={p.display_name} id={p.id} /><span translate="no">{p.display_name} <small className="muted">{p.username}</small></span>{p.role && <small className="muted">{t(`common.role.${p.role}`)}</small>}
            </button>
          ))}
        </motion.div>
      )}
    </div>
  )
}

// ---- actions used by menus, toolbars and shortcuts ----

export function useFileActions() {
  const me = useMe()
  const navigate = useNavigate()
  const restore = useAct((list: string[]) => api('POST', '/batch/restore', { ids: list }), { done: (_, v) => notify({ key: 'files.restored', params: { count: v.length } }) })
  const trash = useAct((nodes: Node[]) => api('POST', '/batch/trash', { ids: ids(nodes) }), {
    done(_, nodes) {
      const mine = nodes.every((n) => n.owner?.id === me.id)
      notify({ key: 'files.trashedMsg', params: { count: nodes.length } }, mine ? { label: { key: 'files.undo' }, run: () => restore.mutate(ids(nodes)) } : undefined)
    },
  })
  const star = useAct((v: { nodes: Node[]; on: boolean }) => api('POST', '/batch/star', { ids: ids(v.nodes), starred: v.on }))
  const move = useAct((v: { nodes: Node[]; to: string; folder: string }) => api('POST', '/batch/move', { ids: ids(v.nodes), parent_id: v.to }), {
    done: (_, v) => notify({ key: 'files.moved', params: { count: v.nodes.length, folder: v.folder } }),
  })
  const leave = useAct(async (nodes: Node[]) => {
    for (const n of nodes) await api('DELETE', `/nodes/${n.id}/shares/${me.id}`)
    refreshFiles()
  })
  return { restore, trash, star, move, leave, navigate }
}
