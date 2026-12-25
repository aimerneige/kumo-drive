import '@fontsource-variable/roboto-flex'
import './styles/tokens.css'
import './styles/ui.css'
import './styles/app.css'
import { QueryClientProvider, useQuery } from '@tanstack/react-query'
import { MotionConfig } from 'motion/react'
import { useCallback, useEffect, useRef } from 'react'
import { createRoot } from 'react-dom/client'
import { BrowserRouter, Navigate, Route, Routes } from 'react-router'
import { I18nProvider, prepareI18n, resolveLocale, savedLocale, useI18n } from './i18n'
import { api, type Bootstrap } from './lib/api'
import { bootstrapQuery, canWrite, queryClient, SiteCtx } from './lib/session'
import { useTheme } from './lib/theme'
import { AdminPage } from './features/admin'
import { AuthPage, Stage } from './features/auth'
import { Browser } from './features/browser'
import { PublicPage } from './features/public'
import { SettingsPage } from './features/settings'
import { Shell } from './features/shell'
import { Button } from './ui/core'
import { SnackbarHost, TooltipHost } from './ui/overlay'

function Pages({ boot }: { boot: Bootstrap }) {
  const { setLocale, localized, locale } = useI18n()
  const { user, site } = boot
  const setSeed = useTheme((s) => s.setSeed)
  useEffect(() => setSeed(site.seed_color), [site.seed_color, setSeed])
  // Signing in on a new device brings the account's language along, unless one
  // was already chosen here.
  const applied = useRef<number | null>(null)
  useEffect(() => {
    if (!user || applied.current === user.id) return
    applied.current = user.id
    if (user.locale && !savedLocale() && user.locale !== locale) void setLocale(user.locale)
  }, [user, locale, setLocale])
  useEffect(() => { if (!user) document.title = localized(site.name, site.default_locale) }, [user, localized, site])
  const home = canWrite(user) ? '/files' : '/shared'
  return (
    <Routes>
      <Route path="/s/:token/:id?" element={<PublicPage />} />
      {!user ? <Route path="*" element={<AuthPage />} /> : (
        <Route element={<Shell />}>
          {canWrite(user) && <Route path="/files" element={<Browser view="folder" />} />}
          {canWrite(user) && <Route path="/trash" element={<Browser view="trash" />} />}
          <Route path="/folder/:id" element={<Browser view="folder" />} />
          <Route path="/shared" element={<Browser view="shared" />} />
          <Route path="/recent" element={<Browser view="recent" />} />
          <Route path="/starred" element={<Browser view="starred" />} />
          <Route path="/search" element={<Browser view="search" />} />
          <Route path="/settings" element={<SettingsPage />} />
          {user.role === 'admin' && <Route path="/admin/:tab?" element={<AdminPage />} />}
          <Route path="*" element={<Navigate to={home} replace />} />
        </Route>
      )}
    </Routes>
  )
}

function App({ first }: { first: Bootstrap }) {
  const { data = first } = useQuery({ ...bootstrapQuery, initialData: first })
  return <SiteCtx value={data}><Pages boot={data} /></SiteCtx>
}

function Offline({ error: e }: { error: unknown }) {
  const { t, error } = useI18n()
  return <Stage title={error(e)}><Button variant="filled" className="big" onClick={() => location.reload()}>{t('common.retry')}</Button></Stage>
}

function Root({ boot, error, i18n }: { boot?: Bootstrap; error?: unknown; i18n: Awaited<ReturnType<typeof prepareI18n>> }) {
  const onChoose = useCallback((tag: string | null) => {
    const b = queryClient.getQueryData<Bootstrap>(['bootstrap'])
    if (!b?.user || b.user.locale === (tag ?? '')) return
    queryClient.setQueryData(['bootstrap'], { ...b, user: { ...b.user, locale: tag ?? '' } })
    api('PATCH', '/me', { locale: tag ?? '' }).catch(() => {})
  }, [])
  return (
    <QueryClientProvider client={queryClient}>
      <I18nProvider initial={i18n} siteDefault={boot?.site.default_locale} onChoose={onChoose}>
        <MotionConfig reducedMotion="user">
          <BrowserRouter>{boot ? <App first={boot} /> : <Offline error={error} />}</BrowserRouter>
          <SnackbarHost />
          <TooltipHost />
        </MotionConfig>
      </I18nProvider>
    </QueryClientProvider>
  )
}

async function start() {
  let boot: Bootstrap | undefined
  let error: unknown
  try {
    boot = await queryClient.fetchQuery(bootstrapQuery)
  } catch (e) {
    error = e
    useTheme.getState().setSeed(useTheme.getState().seed)
  }
  const i18n = await prepareI18n(resolveLocale(savedLocale() ?? boot?.user?.locale, boot?.site.default_locale))
  createRoot(document.getElementById('root')!).render(<Root boot={boot} error={error} i18n={i18n} />)
}
void start()
