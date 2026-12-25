import { useQuery } from '@tanstack/react-query'
import { AnimatePresence, motion } from 'motion/react'
import { useEffect, useState, type ReactNode } from 'react'
import { locales, registry, useI18n } from '../i18n'
import { api, ApiError } from '../lib/api'
import { useAct, useMe } from '../lib/session'
import { notify } from '../lib/store'
import { useTheme, type Mode } from '../lib/theme'
import { Avatar, Button, Icon, IconButton, Segmented, Select, spring, TextField, type IconName } from '../ui/core'
import { PasswordField } from './auth'

export function Section({ title, icon, children }: { title: string; icon: IconName; children: ReactNode }) {
  return <section className="panel"><h2><Icon name={icon} />{title}</h2>{children}</section>
}

export function Page({ title, children, extra }: { title: string; children: ReactNode; extra?: ReactNode }) {
  useEffect(() => { document.title = title }, [title])
  return (
    <motion.div className="settings-page" initial={{ opacity: 0, y: 16 }} animate={{ opacity: 1, y: 0 }} transition={spring}>
      <div className="page-head"><h1>{title}</h1>{extra}</div>
      {children}
    </motion.div>
  )
}

interface Session { id: string; user_agent: string; ip: string; seen_at: string; current: boolean }

function parseUA(ua: string) {
  const find = (list: [RegExp, string][]) => list.find(([re]) => re.test(ua))?.[1]
  const browser = find([[/Edg\//, 'Edge'], [/OPR\//, 'Opera'], [/Firefox\//, 'Firefox'], [/Chrome\//, 'Chrome'], [/Safari\//, 'Safari']])
  const os = find([[/Android/, 'Android'], [/iPhone|iPad/, 'iOS'], [/Windows/, 'Windows'], [/Mac OS/, 'macOS'], [/Linux/, 'Linux']])
  return browser && os ? { browser, os } : null
}

export function SettingsPage() {
  const { t, choice, setLocale, fmt, error } = useI18n()
  const me = useMe()
  const theme = useTheme()
  const [name, setName] = useState(me.display_name)
  const [pw, setPw] = useState({ current: '', password: '' })
  const profile = useAct(() => api('PATCH', '/me', { display_name: name }), { refresh: [['bootstrap'], ['list']], done: () => notify({ key: 'common.saved' }) })
  const change = useAct(() => api('POST', '/me/password', pw), { quiet: true, refresh: [['sessions']], done: () => { setPw({ current: '', password: '' }); notify({ key: 'settings.passwordChanged' }) } })
  const sessions = useQuery({ queryKey: ['sessions'], queryFn: () => api<Session[]>('GET', '/me/sessions') })
  const revoke = useAct((id: string) => api('DELETE', `/me/sessions/${id}`), { refresh: [['sessions']] })
  const wrong = change.error instanceof ApiError && change.error.code === 'password_wrong'
  const modes: { value: Mode; label: string; icon: IconName }[] = [
    { value: 'system', label: t('common.theme.system'), icon: 'contrast' }, { value: 'light', label: t('common.theme.light'), icon: 'light_mode' }, { value: 'dark', label: t('common.theme.dark'), icon: 'dark_mode' },
  ]
  return (
    <Page title={t('nav.settings')}>
      <Section title={t('settings.profile')} icon="person">
        <form className="row" onSubmit={(e) => { e.preventDefault(); profile.mutate() }}>
          <Avatar name={name || me.username} id={me.id} size={56} />
          <TextField label={t('auth.displayName')} value={name} onChange={(e) => setName(e.target.value)} hint={<><span translate="no">{me.username}</span> · {t(`common.role.${me.role}`)}</>} maxLength={64} />
          <Button variant="filled" type="submit" busy={profile.isPending} disabled={name.trim() === me.display_name || !name.trim()}>{t('common.save')}</Button>
        </form>
      </Section>
      <Section title={t('settings.appearance')} icon="contrast">
        <div className="stack">
          <Segmented label={t('common.theme.label')} value={theme.mode} options={modes} onChange={(m, e) => theme.setMode(m, { x: e.clientX, y: e.clientY })} />
          <Select label={t('common.language')} value={choice ?? ''} onChange={(v) => void setLocale(v || null)}
            options={[{ value: '', label: t('common.languageAuto') }, ...locales.map((l) => ({ value: l, label: registry[l].nativeName, raw: true }))]} />
        </div>
      </Section>
      <Section title={t('settings.security')} icon="lock">
        <form className="stack" onSubmit={(e) => { e.preventDefault(); change.mutate() }}>
          <input type="text" name="username" autoComplete="username" value={me.username} readOnly hidden />
          <PasswordField label={t('settings.currentPassword')} value={pw.current} onChange={(e) => setPw({ ...pw, current: e.target.value })} error={wrong ? error(change.error) : undefined} autoComplete="current-password" />
          <PasswordField label={t('settings.newPassword')} value={pw.password} onChange={(e) => setPw({ ...pw, password: e.target.value })} error={change.error && !wrong ? error(change.error) : undefined} hint={t('auth.passwordHint')} autoComplete="new-password" />
          <Button variant="filled" type="submit" busy={change.isPending} disabled={!pw.current || !pw.password}>{t('settings.changePassword')}</Button>
        </form>
      </Section>
      <Section title={t('settings.sessions')} icon="devices">
        <AnimatePresence initial={false}>
          {sessions.data?.map((s) => {
            const ua = parseUA(s.user_agent)
            return (
              <motion.div key={s.id} layout className="person" exit={{ opacity: 0, x: 40 }} transition={spring}>
                <Icon name="devices" />
                <div><b>{ua ? t('settings.device', ua) : t('settings.unknownDevice')}</b><small className="muted">{s.current ? t('settings.thisDevice') : fmt.relative(s.seen_at)} · <span translate="no">{s.ip}</span></small></div>
                {!s.current && <IconButton icon="logout" label={t('settings.revoke')} onClick={() => revoke.mutate(s.id)} />}
              </motion.div>
            )
          })}
        </AnimatePresence>
      </Section>
    </Page>
  )
}
