import { useInfiniteQuery, useQuery } from '@tanstack/react-query'
import { AnimatePresence, motion } from 'motion/react'
import { useEffect, useState } from 'react'
import { NavLink, useParams } from 'react-router'
import { locales, registry, useI18n, type MessageKey } from '../i18n'
import { api, ApiError, type AdminUser, type Role, type Settings } from '../lib/api'
import { useAct, useMe } from '../lib/session'
import { notify } from '../lib/store'
import { useTheme } from '../lib/theme'
import { Avatar, Button, Icon, IconButton, Loading, Meter, ripple, Select, spring, Switch, TextField, type IconName } from '../ui/core'
import { Dialog } from '../ui/overlay'
import { PasswordField } from './auth'
import { Page, Section } from './settings'

const GB = 1024 ** 3
const TABS = ['overview', 'users', 'settings', 'audit'] as const
const usersQuery = { queryKey: ['admin', 'users'], queryFn: () => api<AdminUser[]>('GET', '/admin/users') }

export function AdminPage() {
  const { t } = useI18n()
  const { tab = 'overview' } = useParams()
  return (
    <Page title={t('nav.admin')}>
      <nav className="tabs">
        {TABS.map((k) => (
          <NavLink key={k} to={`/admin/${k}`} className={`tab state ${tab === k ? 'on' : ''}`} onPointerDown={ripple}>
            {t(`admin.tab.${k}`)}{tab === k && <motion.span layoutId="tab-line" className="tab-line" transition={spring} />}
          </NavLink>
        ))}
      </nav>
      <motion.div key={tab} initial={{ opacity: 0, x: 24 }} animate={{ opacity: 1, x: 0 }} transition={spring}>
        {tab === 'users' ? <Users /> : tab === 'settings' ? <ServerSettings /> : tab === 'audit' ? <AuditLog /> : <Overview />}
      </motion.div>
    </Page>
  )
}

interface Stats { users: number; files: number; folders: number; used: number; disk_free: number; disk_total: number; db_driver: string }

function Overview() {
  const { t, fmt } = useI18n()
  const q = useQuery({ queryKey: ['admin', 'stats'], queryFn: () => api<Stats>('GET', '/admin/stats') })
  const users = useQuery(usersQuery)
  if (!q.data) return <Loading />
  const s = q.data
  const top = [...(users.data ?? [])].sort((a, b) => b.used - a.used).slice(0, 8)
  const most = Math.max(1, ...top.map((u) => u.used))
  const tiles: [IconName, string, string][] = [
    ['group', t('admin.stats.users'), fmt.number(s.users)], ['draft-fill', t('admin.stats.files'), fmt.number(s.files)],
    ['folder', t('admin.stats.folders'), fmt.number(s.folders)], ['cloud', t('admin.stats.used'), fmt.bytes(s.used)],
  ]
  return (
    <>
      <div className="tiles">
        {tiles.map(([icon, label, value], i) => (
          <motion.div key={label} className={`tile c${i % 4}`} initial={{ opacity: 0, scale: 0.85 }} animate={{ opacity: 1, scale: 1 }} transition={{ ...spring, delay: i * 0.05 }}>
            <Icon name={icon} /><strong>{value}</strong><span>{label}</span>
          </motion.div>
        ))}
      </div>
      <Section title={t('admin.stats.disk')} icon="hard_drive">
        <Meter value={s.disk_total ? 1 - s.disk_free / s.disk_total : 0} label={t('admin.stats.disk')} />
        <p className="muted">{t('admin.stats.diskFree', { free: fmt.bytes(s.disk_free), total: fmt.bytes(s.disk_total) })}</p>
        <p className="muted with-icon"><Icon name="database" size={20} />{t('admin.stats.database')}: <span translate="no">{{ sqlite: 'SQLite', mysql: 'MySQL', postgres: 'PostgreSQL' }[s.db_driver]}</span></p>
      </Section>
      <Section title={t('admin.stats.topUsers')} icon="group">
        <div className="bars">{top.map((u) => <div key={u.id}><span translate="no">{u.display_name}</span><Meter value={(u.used / most) * 0.9} label={u.display_name} /><small>{fmt.bytes(u.used)}</small></div>)}</div>
      </Section>
    </>
  )
}

function Users() {
  const { t, fmt } = useI18n()
  const me = useMe()
  const q = useQuery(usersQuery)
  const [edit, setEdit] = useState<AdminUser | 'new' | null>(null)
  const [gone, setGone] = useState<AdminUser | null>(null)
  if (!q.data) return <Loading />
  return (
    <section className="panel">
      <div className="panel-head"><Button variant="filled" icon="person_add" onClick={() => setEdit('new')}>{t('admin.users.add')}</Button></div>
      <div className="user-list">
        <AnimatePresence initial={false}>
          {q.data.map((u) => (
            <motion.div key={u.id} layout exit={{ opacity: 0, scale: 0.9 }} transition={spring} className={`user-row ${u.disabled ? 'off' : ''}`}>
              <Avatar name={u.display_name} id={u.id} size={40} />
              <div className="user-name"><b translate="no">{u.display_name}</b><small className="muted"><span translate="no">{u.username}</span>{u.id === me.id && ` · ${t('admin.users.you')}`}</small></div>
              <span className={`role r-${u.role}`}>{u.disabled ? t('admin.users.disabled') : t(`common.role.${u.role}`)}</span>
              <div className="user-usage">{(u.role !== 'viewer' || u.used > 0) && <>{u.quota > 0 && <Meter value={u.used / u.quota} label={t('admin.users.quota')} />}<small className="muted">{fmt.bytes(u.used)} / {u.quota ? fmt.bytes(u.quota) : t('common.unlimited')}</small></>}</div>
              <small className="muted user-login" title={t('admin.users.lastLogin')}>{u.last_login_at ? fmt.relative(u.last_login_at) : t('admin.users.never')}</small>
              <IconButton icon="edit" label={t('admin.users.edit', { name: u.display_name })} onClick={() => setEdit(u)} />
              <IconButton icon="delete" label={t('admin.users.deleteTitle', { name: u.display_name })} disabled={u.id === me.id} onClick={() => setGone(u)} />
            </motion.div>
          ))}
        </AnimatePresence>
      </div>
      <UserDialog user={edit} onClose={() => setEdit(null)} />
      <DeleteDialog user={gone} onClose={() => setGone(null)} />
    </section>
  )
}

const ROLE_ICON: Record<Role, IconName> = { admin: 'admin_panel_settings', member: 'edit', viewer: 'visibility' }

function UserDialog({ user, onClose }: { user: AdminUser | 'new' | null; onClose(): void }) {
  const { t, error, fmt } = useI18n()
  const me = useMe()
  const isNew = user === 'new'
  const blank = { username: '', display_name: '', password: '', role: 'viewer' as Role, quota: '', gb: '10', disabled: false }
  const [f, setF] = useState(blank)
  const [title, setTitle] = useState('')
  const settings = useQuery({ queryKey: ['admin', 'settings'], queryFn: () => api<Settings>('GET', '/admin/settings') })
  const save = useAct(() => {
    const body = { ...f, quota_bytes: f.quota === '' ? null : f.quota === '0' ? 0 : Math.round(Number(f.gb) * GB) }
    return isNew ? api('POST', '/admin/users', body) : api('PATCH', `/admin/users/${(user as AdminUser).id}`, body)
  }, { quiet: true, refresh: [['admin'], ['bootstrap'], ['usage']], done: onClose })
  useEffect(() => {
    if (!user) return
    save.reset()
    setTitle(user === 'new' ? t('admin.users.add') : t('admin.users.edit', { name: user.display_name }))
    setF(user === 'new' ? blank : {
      username: user.username, display_name: user.display_name, password: '', role: user.role, disabled: user.disabled,
      quota: user.quota_bytes === null ? '' : user.quota_bytes === 0 ? '0' : 'custom', gb: user.quota_bytes ? String(+(user.quota_bytes / GB).toFixed(2)) : '10',
    })
  }, [user]) // eslint-disable-line react-hooks/exhaustive-deps
  const code = save.error instanceof ApiError ? save.error.code : ''
  const err = save.error ? error(save.error) : undefined
  const on = { user: code.startsWith('username'), pw: code.startsWith('password') }
  const self = !isNew && (user as AdminUser | null)?.id === me.id
  const def = settings.data?.default_quota ?? 0
  return (
    <Dialog open={!!user} title={title} onClose={onClose} onSubmit={() => save.mutate()}
      actions={<><Button onClick={onClose}>{t('common.cancel')}</Button><Button variant="filled" type="submit" busy={save.isPending} disabled={!f.username || (isNew && !f.password) || (f.quota === 'custom' && !(Number(f.gb) > 0))}>{isNew ? t('common.create') : t('common.save')}</Button></>}>
      <div className="stack">
        {isNew && <TextField label={t('auth.username')} value={f.username} onChange={(e) => setF({ ...f, username: e.target.value })} error={on.user ? err : undefined} hint={t('auth.usernameHint')} autoComplete="off" autoCapitalize="none" data-autofocus />}
        <TextField label={t('auth.displayName')} value={f.display_name} onChange={(e) => setF({ ...f, display_name: e.target.value })} autoComplete="off" />
        {!self && <PasswordField label={isNew ? t('auth.password') : t('admin.users.newPassword')} value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} error={on.pw ? err : undefined} hint={t('auth.passwordHint')} autoComplete="new-password" />}
        <div className="role-cards" role="radiogroup" aria-label={t('admin.users.role')}>
          {(['admin', 'member', 'viewer'] as const).map((r) => (
            <button key={r} type="button" role="radio" aria-checked={f.role === r} disabled={self} className="role-card state" onPointerDown={ripple} onClick={() => setF({ ...f, role: r })}>
              <Icon name={ROLE_ICON[r]} /><span><b>{t(`common.role.${r}`)}</b><small>{t(`admin.users.roleHint.${r}`)}</small></span>
            </button>
          ))}
        </div>
        {f.role !== 'viewer' && (
          <div className="row">
            <Select label={t('admin.users.quota')} value={f.quota} onChange={(quota) => setF({ ...f, quota })}
              options={[{ value: '', label: t('admin.users.quotaDefault', { size: def ? fmt.bytes(def) : t('common.unlimited') }) }, { value: 'custom', label: t('admin.users.quotaCustom') }, { value: '0', label: t('common.unlimited') }]} />
            {f.quota === 'custom' && <TextField label={t('admin.users.sizeGb')} type="number" min="0.01" step="any" value={f.gb} onChange={(e) => setF({ ...f, gb: e.target.value })} />}
          </div>
        )}
        {!isNew && !self && <Switch label={t('admin.users.disable')} checked={f.disabled} onChange={(disabled) => setF({ ...f, disabled })} />}
        {err && !on.user && !on.pw && <p className="form-error" role="alert">{err}</p>}
      </div>
    </Dialog>
  )
}

function DeleteDialog({ user, onClose }: { user: AdminUser | null; onClose(): void }) {
  const { t } = useI18n()
  const [shown, setShown] = useState<AdminUser | null>(null)
  const [files, setFiles] = useState('transfer')
  useEffect(() => { if (user) [setShown(user), setFiles('transfer')] }, [user])
  const del = useAct(() => api('DELETE', `/admin/users/${shown!.id}?files=${files}`), { refresh: [['admin'], ['list'], ['usage']], done: onClose })
  return (
    <Dialog open={!!user} title={t('admin.users.deleteTitle', { name: shown?.display_name ?? '' })} icon="delete_forever" onClose={onClose} onSubmit={() => del.mutate()}
      actions={<><Button onClick={onClose} data-autofocus>{t('common.cancel')}</Button><Button variant="danger" type="submit" busy={del.isPending}>{t('common.delete')}</Button></>}>
      <p>{t('admin.users.deleteBody')}</p>
      <div className="role-cards" role="radiogroup">
        {([['transfer', 'drive_file_move', t('admin.users.transfer'), t('admin.users.transferHint', { name: shown?.username ?? '' })], ['delete', 'delete_forever', t('admin.users.deleteFiles'), t('admin.users.deleteFilesHint')]] as [string, IconName, string, string][]).map(([v, icon, label, hint]) => (
          <button key={v} type="button" role="radio" aria-checked={files === v} className="role-card state" onPointerDown={ripple} onClick={() => setFiles(v)}><Icon name={icon} /><span><b>{label}</b><small>{hint}</small></span></button>
        ))}
      </div>
    </Dialog>
  )
}

/** One text per language, with a tab for each registered locale. */
function LocalizedField({ label, hint, value, main, onChange }: { label: string; hint?: string; value: Record<string, string>; main: string; onChange(v: Record<string, string>): void }) {
  const { locale } = useI18n()
  const [tag, setTag] = useState(locales.includes(locale) ? locale : main)
  return (
    <div className="localized">
      <div className="chips" role="tablist" aria-label={label}>
        {locales.map((l) => (
          <button key={l} type="button" role="tab" aria-selected={l === tag} className="chip state" onClick={() => setTag(l)} translate="no">
            {registry[l].nativeName}{value[l] && <i className="dot" />}
          </button>
        ))}
      </div>
      <TextField key={tag} lang={tag} label={label} hint={hint} value={value[tag] ?? ''} placeholder={value[main] || ' '} onChange={(e) => onChange({ ...value, [tag]: e.target.value })} maxLength={500} />
    </div>
  )
}

const SEEDS = ['#3F6BD8', '#00796B', '#4C7D2C', '#B3560B', '#B3264A', '#7A4DB8', '#5D6470']

function ServerSettings() {
  const { t } = useI18n()
  const setSeed = useTheme((s) => s.setSeed)
  const q = useQuery({ queryKey: ['admin', 'settings'], queryFn: () => api<Settings>('GET', '/admin/settings') })
  const [s, setS] = useState<Settings | null>(null)
  const saved = q.data
  useEffect(() => { if (saved) setS(saved) }, [saved])
  useEffect(() => { if (s && /^#[0-9a-f]{6}$/i.test(s.seed_color)) setSeed(s.seed_color) }, [s?.seed_color, setSeed]) // live preview
  useEffect(() => () => { if (saved) setSeed(saved.seed_color) }, [saved, setSeed])
  const save = useAct(() => api<Settings>('PUT', '/admin/settings', s), { refresh: [['admin'], ['bootstrap'], ['usage']], done: () => notify({ key: 'common.saved' }) })
  if (!s) return <Loading />
  const set = (p: Partial<Settings>) => setS({ ...s, ...p })
  const number = (label: string, k: 'trash_retention_days' | 'session_days', hint?: string) => (
    <TextField type="number" min={0} step={1} label={label} hint={hint} value={s[k]} onChange={(e) => set({ [k]: Math.trunc(Number(e.target.value)) })} />
  )
  const gb = (label: string, k: 'default_quota' | 'max_upload_size') => (
    <TextField type="number" min={0} step="any" label={label} hint={t('admin.settings.zeroUnlimited')} defaultValue={+(s[k] / GB).toFixed(2)} onChange={(e) => set({ [k]: Math.round(Number(e.target.value) * GB) })} />
  )
  const dirty = JSON.stringify(s) !== JSON.stringify(saved)
  return (
    <form onSubmit={(e) => { e.preventDefault(); save.mutate() }}>
      <Section title={t('admin.settings.general')} icon="settings">
        <div className="stack">
          <LocalizedField label={t('admin.settings.siteName')} hint={t('admin.settings.perLanguage')} value={s.site_name} main={s.default_locale} onChange={(site_name) => set({ site_name })} />
          <LocalizedField label={t('admin.settings.announcement')} hint={t('admin.settings.announcementHint')} value={s.announcement} main={s.default_locale} onChange={(announcement) => set({ announcement })} />
          <Select label={t('admin.settings.defaultLocale')} value={s.default_locale} onChange={(default_locale) => set({ default_locale })} options={locales.map((l) => ({ value: l, label: registry[l].nativeName, raw: true }))} />
          <p className="muted small">{t('admin.settings.defaultLocaleHint')}</p>
          <div className="seeds" role="radiogroup" aria-label={t('admin.settings.color')}>
            <span>{t('admin.settings.color')}</span>
            {SEEDS.map((c) => <button key={c} type="button" role="radio" aria-checked={s.seed_color.toUpperCase() === c} aria-label={c} style={{ background: c }} onClick={() => set({ seed_color: c })}><Icon name="check" size={20} /></button>)}
            <label className="seed-custom" data-tip={t('admin.settings.customColor')}><input type="color" aria-label={t('admin.settings.customColor')} value={s.seed_color} onChange={(e) => set({ seed_color: e.target.value })} /></label>
          </div>
        </div>
      </Section>
      <Section title={t('admin.settings.access')} icon="lock">
        <div className="stack">
          <Switch label={t('admin.settings.registration')} checked={s.allow_registration} onChange={(allow_registration) => set({ allow_registration })} />
          {s.allow_registration && <Select label={t('admin.settings.registrationRole')} value={s.registration_role} onChange={(r) => set({ registration_role: r as Role })} options={(['viewer', 'member'] as const).map((r) => ({ value: r, label: t(`common.role.${r}`) }))} />}
          <Switch label={t('admin.settings.links')} hint={t('admin.settings.linksHint')} checked={s.allow_public_links} onChange={(allow_public_links) => set({ allow_public_links })} />
          {number(t('admin.settings.sessionDays'), 'session_days')}
        </div>
      </Section>
      <Section title={t('admin.settings.storage')} icon="hard_drive">
        <div className="stack">
          {gb(t('admin.settings.defaultQuota'), 'default_quota')}
          {gb(t('admin.settings.maxUpload'), 'max_upload_size')}
          {number(t('admin.settings.trashDays'), 'trash_retention_days', t('admin.settings.zeroNever'))}
        </div>
      </Section>
      <AnimatePresence>
        {dirty && (
          <motion.div className="save-bar" initial={{ y: 80, opacity: 0 }} animate={{ y: 0, opacity: 1 }} exit={{ y: 80, opacity: 0 }} transition={spring}>
            <Button onClick={() => setS(saved!)}>{t('common.cancel')}</Button><Button variant="filled" type="submit" busy={save.isPending}>{t('common.save')}</Button>
          </motion.div>
        )}
      </AnimatePresence>
    </form>
  )
}

interface AuditEntry { id: number; actor: string; action: string; target: string; ip: string; at: string }

function AuditLog() {
  const { t, fmt } = useI18n()
  const q = useInfiniteQuery({
    queryKey: ['admin', 'audit'], initialPageParam: '',
    queryFn: ({ pageParam }) => api<{ items: AuditEntry[]; more: boolean }>('GET', `/admin/audit?before=${pageParam}`),
    getNextPageParam: (p) => (p.more ? String(p.items[p.items.length - 1].id) : undefined),
  })
  if (!q.data) return <Loading />
  // The server records codes, so the log follows the reader's language.
  const text = (e: AuditEntry) => t(`admin.audit.action.${e.action}` as 'admin.audit.action.user_created' & MessageKey, { target: e.target })
  return (
    <section className="panel">
      <table className="audit">
        <thead><tr><th>{t('admin.audit.time')}</th><th>{t('admin.audit.who')}</th><th>{t('admin.audit.what')}</th><th>{t('admin.audit.address')}</th></tr></thead>
        <tbody>{q.data.pages.flatMap((p) => p.items).map((e) => <tr key={e.id}><td title={fmt.dateTime(e.at)}>{fmt.relative(e.at)}</td><td translate="no">{e.actor || '—'}</td><td>{text(e)}</td><td translate="no">{e.ip}</td></tr>)}</tbody>
      </table>
      {q.hasNextPage && <Button variant="tonal" busy={q.isFetchingNextPage} onClick={() => q.fetchNextPage()}>{t('admin.audit.more')}</Button>}
    </section>
  )
}
