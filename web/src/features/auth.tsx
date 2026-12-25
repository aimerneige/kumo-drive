import { motion } from 'motion/react'
import { useState, type ReactNode } from 'react'
import { registry, useI18n, locales } from '../i18n'
import { api, ApiError, type Me } from '../lib/api'
import { queryClient, useAct, useBoot } from '../lib/session'
import { useTheme } from '../lib/theme'
import { Button, Icon, IconButton, spring, TextField } from '../ui/core'
import { below, Menu, type Anchor } from '../ui/overlay'
import { MorphShape } from '../ui/shapes'

export function LocaleMenu({ withLabel }: { withLabel?: boolean }) {
  const { t, choice, locale, setLocale } = useI18n()
  const [at, setAt] = useState<Anchor | null>(null)
  const open = (e: React.MouseEvent) => setAt(below(e.currentTarget, 'end'))
  return (
    <>
      {withLabel
        ? <Button variant="outlined" icon="language" onClick={open}><span translate="no">{registry[locale]?.nativeName ?? locale}</span></Button>
        : <IconButton icon="language" label={t('common.language')} onClick={open} />}
      <Menu anchor={at} onClose={() => setAt(null)} items={[
        { label: t('common.languageAuto'), checked: choice === null, onSelect: () => setLocale(null) },
        ...locales.map((tag, i) => ({ label: registry[tag].nativeName, checked: choice === tag, divider: i === 0, onSelect: () => void setLocale(tag) })),
      ]} />
    </>
  )
}

export function ThemeButton() {
  const { t } = useI18n()
  const { mode, setMode } = useTheme()
  const dark = mode === 'dark' || (mode === 'system' && document.documentElement.dataset.theme === 'dark')
  return (
    <IconButton icon={dark ? 'light_mode' : 'dark_mode'} label={dark ? t('common.theme.light') : t('common.theme.dark')}
      onClick={(e) => setMode(dark ? 'light' : 'dark', { x: e.clientX, y: e.clientY })} />
  )
}

export function Logo({ size = 40 }: { size?: number }) {
  return <MorphShape size={size} className="logo" start={1} period={2.4}><Icon name="cloud-fill" size={size * 0.55} /></MorphShape>
}

/** The centred card with drifting shapes shared by all signed-out pages. */
export function Stage({ title, hint, children }: { title: ReactNode; hint?: ReactNode; children: ReactNode }) {
  return (
    <div className="stage">
      <div className="stage-shapes" aria-hidden>
        <MorphShape size="46vmax" className="s1" period={3.2} />
        <MorphShape size="34vmax" className="s2" start={2} period={2.7} />
        <MorphShape size="20vmax" className="s3" start={4} period={2.2} />
      </div>
      <div className="stage-tools"><ThemeButton /><LocaleMenu withLabel /></div>
      <motion.main className="stage-card" initial={{ y: 48, scale: 0.94, opacity: 0 }} animate={{ y: 0, scale: 1, opacity: 1 }} transition={{ type: 'spring', duration: 0.7, bounce: 0.3 }}>
        <Logo size={64} />
        <h1>{title}</h1>
        {hint && <p className="muted">{hint}</p>}
        {children}
      </motion.main>
    </div>
  )
}

export function PasswordField(p: React.ComponentProps<typeof TextField>) {
  const { t } = useI18n()
  const [show, setShow] = useState(false)
  return (
    <TextField {...p} type={show ? 'text' : 'password'}
      trailing={<IconButton icon={show ? 'visibility_off' : 'visibility'} label={show ? t('common.hidePassword') : t('common.showPassword')} onClick={() => setShow(!show)} />} />
  )
}

type Field = 'code' | 'username' | 'password' | 'form'
const FIELD_OF: Record<string, Field> = {
  setup_code_invalid: 'code', username_invalid: 'username', username_taken: 'username', password_too_short: 'password', password_too_long: 'password',
}

export function AuthPage() {
  const { t, rich, error, localized, locale } = useI18n()
  const { needs_setup, site } = useBoot()
  const [register, setRegister] = useState(false)
  const [f, setF] = useState({ code: '', username: '', display_name: '', password: '' })
  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement>) => setF({ ...f, [k]: e.target.value })
  const mode = needs_setup ? 'setup' : register && site.allow_registration ? 'register' : 'login'

  const submit = useAct(() => api<Me>('POST', mode === 'setup' ? '/setup' : `/auth/${mode}`, { ...f, locale }), {
    quiet: true,
    refresh: [],
    done: () => {
      queryClient.removeQueries({ predicate: (q) => q.queryKey[0] !== 'bootstrap' }) // nothing cached for a previous user
      void queryClient.invalidateQueries({ queryKey: ['bootstrap'] })
    },
  })
  const err = submit.error
  const where = err && ((err instanceof ApiError && FIELD_OF[err.code]) || 'form')
  const at = (k: Field) => (where === k ? error(err) : undefined)
  const link = (go: boolean) => (chunks: ReactNode) => <a href="#" onClick={(e) => { e.preventDefault(); submit.reset(); setRegister(go) }}>{chunks}</a>
  const isNew = mode !== 'login'

  return (
    <Stage title={t(mode === 'setup' ? 'auth.setupTitle' : mode === 'register' ? 'auth.register' : 'auth.signIn')}
      hint={mode === 'setup' ? t('auth.setupHint') : t('auth.signInHint', { site: localized(site.name, site.default_locale) })}>
      <motion.form key={mode} noValidate onSubmit={(e) => { e.preventDefault(); submit.mutate() }}
        initial={{ x: isNew ? 32 : -32, opacity: 0 }} animate={{ x: 0, opacity: 1 }} transition={spring}>
        {mode === 'setup' && <TextField label={t('auth.setupCode')} value={f.code} onChange={set('code')} error={at('code')} autoFocus autoComplete="off" spellCheck={false} />}
        <TextField label={t('auth.username')} value={f.username} onChange={set('username')} error={at('username')} hint={isNew && t('auth.usernameHint')}
          autoFocus={mode !== 'setup'} autoComplete="username" autoCapitalize="none" spellCheck={false} name="username" />
        {mode === 'register' && <TextField label={t('auth.displayName')} value={f.display_name} onChange={set('display_name')} autoComplete="name" />}
        <PasswordField label={t('auth.password')} value={f.password} onChange={set('password')} error={at('password')} hint={isNew && t('auth.passwordHint')}
          autoComplete={isNew ? 'new-password' : 'current-password'} name="password" />
        {where === 'form' && (
          <motion.p key={submit.failureCount + String(submit.submittedAt)} role="alert" className="form-error" initial={{ x: 0 }} animate={{ x: [0, -8, 8, -5, 5, 0] }} transition={{ duration: 0.4 }}>
            <Icon name="error-fill" size={20} />{error(err)}
          </motion.p>
        )}
        <Button variant="filled" type="submit" className="big" busy={submit.isPending} disabled={!f.username || !f.password}>
          {t(mode === 'setup' ? 'auth.setupSubmit' : mode === 'register' ? 'auth.register' : 'auth.signIn')}
        </Button>
        {site.allow_registration && !needs_setup && (
          <p className="muted small">{mode === 'register' ? rich('auth.toSignIn', { a: link(false) }) : rich('auth.toRegister', { a: link(true) })}</p>
        )}
      </motion.form>
    </Stage>
  )
}
