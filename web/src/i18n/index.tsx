import { createContext, use, useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import { flushSync } from 'react-dom'
import { IntlMessageFormat } from 'intl-messageformat'
import { fallbackChain, flatten, negotiate, pickLocalized, pseudo, PSEUDO_LOCALE, SOURCE_LOCALE, type LocaleMeta, type Registry, type Tree } from './core'
import type { MessageKey, MessageParams } from './messages.gen'
import { ApiError } from '../lib/api'

export type { MessageKey }

// ---- registry: every directory under locales/ is a language ----

const metas = import.meta.glob<LocaleMeta>('./locales/*/meta.json', { eager: true, import: 'default' })
const files = import.meta.glob<Tree>(['./locales/*/*.json', '!./locales/*/meta.json'], { import: 'default' })

export const registry: Registry = Object.fromEntries(Object.entries(metas).map(([p, m]) => [p.split('/')[2], m]))
export const locales = Object.keys(registry)

type Bundle = Record<string, string>
const loaded = new Map<string, Promise<Bundle>>()

function loadBundle(tag: string): Promise<Bundle> {
  let b = loaded.get(tag)
  if (!b) {
    b = Promise.all(
      Object.entries(files)
        .filter(([p]) => p.split('/')[2] === tag)
        .map(async ([p, load]) => flatten(await load(), p.split('/')[3].replace('.json', ''))),
    ).then((parts) => Object.assign({}, ...parts))
    b.catch(() => loaded.delete(tag)) // a failed download may be retried
    loaded.set(tag, b)
  }
  return b
}

// ---- choosing a language: explicit choice > browser > site default ----

const STORE_KEY = 'kumo.locale'
const known = (t: string | null | undefined) => !!t && (t in registry || (t === PSEUDO_LOCALE && import.meta.env.VITE_PSEUDO === '1'))

export const savedLocale = () => {
  const t = localStorage.getItem(STORE_KEY)
  return known(t) ? t : null
}

export function resolveLocale(chosen: string | null | undefined, siteDefault?: string): string {
  if (known(chosen)) return chosen!
  return negotiate([...navigator.languages, siteDefault ?? SOURCE_LOCALE], locales) ?? SOURCE_LOCALE
}

// ---- public types ----

type ParamsOf<K extends MessageKey> = K extends keyof MessageParams ? [MessageParams[K]] : []
/** A message not yet rendered, so it can sit in state and follow language changes. */
export type Msg = { [K in MessageKey]: K extends keyof MessageParams ? { key: K; params: MessageParams[K] } : { key: K } }[MessageKey]

export interface I18n {
  locale: string
  /** The user's explicit choice; null means "follow the browser". */
  choice: string | null
  setLocale(tag: string | null): Promise<void>
  t<K extends MessageKey>(key: K, ...params: ParamsOf<K>): string
  /** Like t, for messages with markup such as <b>. */
  rich<K extends MessageKey>(key: K, ...params: ParamsOf<K>): ReactNode
  msg(m: Msg): string
  error(e: unknown): string
  localized(map: Record<string, string> | undefined, siteDefault: string): string
  fmt: Formatters
  compare(a: string, b: string): number
}

export interface Formatters {
  bytes(n: number): string
  number(n: number): string
  percent(n: number): string
  date(d: string | Date): string
  dateTime(d: string | Date): string
  relative(d: string | Date): string
  duration(seconds: number): string
}

const UNITS = ['byte', 'kilobyte', 'megabyte', 'gigabyte', 'terabyte', 'petabyte']

function formatters(locale: string): Formatters {
  const date = new Intl.DateTimeFormat(locale, { dateStyle: 'medium' })
  const dateTime = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' })
  const time = new Intl.DateTimeFormat(locale, { timeStyle: 'short' })
  const rel = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' })
  const num = new Intl.NumberFormat(locale)
  const pct = new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 0 })
  const unit = (n: number, u: string, digits = 0) =>
    new Intl.NumberFormat(locale, { style: 'unit', unit: u, unitDisplay: u === 'byte' ? 'long' : 'short', maximumFractionDigits: digits }).format(n)
  return {
    number: (n) => num.format(n),
    percent: (n) => pct.format(n),
    bytes(n) {
      let i = 0
      while (n >= 1024 && i < UNITS.length - 1) [n, i] = [n / 1024, i + 1]
      return unit(n, UNITS[i], i > 0 && n < 10 ? 1 : 0)
    },
    date: (d) => date.format(new Date(d)),
    dateTime: (d) => dateTime.format(new Date(d)),
    relative(d) {
      const at = new Date(d)
      const s = (at.getTime() - Date.now()) / 1000
      if (Math.abs(s) < 60) return rel.format(0, 'second')
      if (Math.abs(s) < 3600) return rel.format(Math.trunc(s / 60), 'minute')
      if (at.toDateString() === new Date().toDateString()) return time.format(at)
      const days = Math.round((new Date(at).setHours(0, 0, 0, 0) - new Date().setHours(0, 0, 0, 0)) / 864e5)
      return Math.abs(days) < 7 ? rel.format(days, 'day') : date.format(at)
    },
    duration: (s) => (s < 60 ? unit(Math.ceil(s), 'second') : s < 3600 ? unit(Math.ceil(s / 60), 'minute') : unit(s / 3600, 'hour', 1)),
  }
}

// Error parameters that are byte counts and should read as "1.5 GB".
const BYTE_PARAMS: Record<string, string[]> = { quota_exceeded: ['needed', 'available'], file_too_large: ['max'] }

function createI18n(locale: string, bundles: [string, Bundle][]): Omit<I18n, 'choice' | 'setLocale'> {
  const isPseudo = locale === PSEUDO_LOCALE
  const compiled = new Map<string, IntlMessageFormat>()
  const fmt = formatters(isPseudo ? SOURCE_LOCALE : locale)
  const collator = new Intl.Collator(isPseudo ? SOURCE_LOCALE : locale, { numeric: true, sensitivity: 'base' })

  function compile(key: string) {
    let m = compiled.get(key)
    if (m) return m
    // Format with the locale the text came from: a message that fell back to
    // English needs English plural rules.
    const [tag, bundle] = bundles.find(([, b]) => key in b) ?? [SOURCE_LOCALE, { [key]: `'${key}'` }]
    m = new IntlMessageFormat(bundle[key], tag)
    if (isPseudo) m = new IntlMessageFormat(pseudo(m.getAst()), tag)
    compiled.set(key, m)
    return m
  }
  const t = (key: string, params?: Record<string, unknown>) => String(compile(key).format(params as never))

  return {
    locale,
    fmt,
    t: t as I18n['t'],
    rich: ((key: string, params?: Record<string, unknown>) => {
      const out = compile(key).format(params as never) as ReactNode | ReactNode[]
      return Array.isArray(out) ? out.map((n, i) => <span key={i} style={{ display: 'contents' }}>{n}</span>) : out
    }) as I18n['rich'],
    msg: (m) => t(m.key, 'params' in m ? m.params : undefined),
    error(e) {
      if (!(e instanceof ApiError)) return t('errors.unknown')
      const key = `errors.${e.code}`
      if (!bundles.some(([, b]) => key in b)) return t('errors.unknown')
      const params = { ...e.params }
      for (const p of BYTE_PARAMS[e.code] ?? []) params[p] = fmt.bytes(Number(params[p]))
      return t(key, params)
    },
    localized: (map, siteDefault) => pickLocalized(map, bundles.map(([tag]) => tag), siteDefault),
    compare: (a, b) => collator.compare(a, b),
  }
}

const Ctx = createContext<I18n | null>(null)

export function useI18n(): I18n {
  return use(Ctx)!
}

export async function prepareI18n(locale: string) {
  const chain = locale === PSEUDO_LOCALE ? [SOURCE_LOCALE] : fallbackChain(locale, registry)
  return createI18n(locale, await Promise.all(chain.map(async (t) => [t, await loadBundle(t)] as [string, Bundle])))
}

export function I18nProvider({ initial, siteDefault, onChoose, children }: {
  initial: Awaited<ReturnType<typeof prepareI18n>>
  siteDefault?: string
  /** Called when the user picks a language, to save it to their account. */
  onChoose?: (tag: string | null) => void
  children: ReactNode
}) {
  const [cur, setCur] = useState(initial)
  const [choice, setChoice] = useState(savedLocale)

  useEffect(() => {
    // `lang` selects the right Han glyph variants and drives hyphenation.
    document.documentElement.lang = cur.locale
    const info = new Intl.Locale(cur.locale) as Intl.Locale & { getTextInfo?(): { direction: string }; textInfo?: { direction: string } }
    document.documentElement.dir = info.getTextInfo?.().direction ?? info.textInfo?.direction ?? 'ltr'
  }, [cur.locale])

  const setLocale = useCallback(
    async (tag: string | null) => {
      const next = await prepareI18n(resolveLocale(tag, siteDefault))
      if (tag) localStorage.setItem(STORE_KEY, tag)
      else localStorage.removeItem(STORE_KEY)
      const apply = () => {
        setChoice(tag)
        setCur(next)
      }
      if (document.startViewTransition) document.startViewTransition(() => flushSync(apply))
      else apply()
      onChoose?.(tag)
    },
    [siteDefault, onChoose],
  )

  const value = useMemo(() => ({ ...cur, choice, setLocale }), [cur, choice, setLocale])
  return <Ctx value={value}>{children}</Ctx>
}
