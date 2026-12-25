// Locale logic with no React and no I/O, so it can be unit-tested in Node.

export interface LocaleMeta {
  /** The language's name in itself, shown in the picker. Never translated. */
  nativeName: string
  /** Where to look for a missing message before the source language. */
  fallback?: string
  /** When true, `npm run check` fails on any missing message. */
  complete?: boolean
}

export type Registry = Record<string, LocaleMeta>

export const SOURCE_LOCALE = 'en'
/** Development-only locale that exposes hard-coded text and tight layouts. */
export const PSEUDO_LOCALE = 'en-XA'

function parts(tag: string) {
  try {
    const l = new Intl.Locale(tag).maximize()
    return { language: l.language, script: l.script, region: l.region }
  } catch {
    return null
  }
}

/**
 * Picks the best available locale for a list of preferences. Script outranks
 * region, so zh-HK prefers a Traditional translation over a Simplified one and
 * still gets Simplified rather than English when that is all there is.
 */
export function negotiate(wanted: readonly string[], available: readonly string[]): string | null {
  for (const w of wanted) {
    const exact = available.find((a) => a.toLowerCase() === w.toLowerCase())
    if (exact) return exact
    const p = parts(w)
    if (!p) continue
    let best: string | null = null
    let score = 0
    for (const a of available) {
      const q = parts(a)
      if (!q || q.language !== p.language) continue
      const s = 1 + (q.script === p.script ? 2 : 0) + (q.region === p.region ? 1 : 0)
      if (s > score) [best, score] = [a, s]
    }
    if (best) return best
  }
  return null
}

/** The order in which locales are searched for a message. */
export function fallbackChain(tag: string, registry: Registry): string[] {
  const chain: string[] = []
  for (let t: string | undefined = tag; t && registry[t] && !chain.includes(t); t = registry[t].fallback) chain.push(t)
  if (!chain.includes(SOURCE_LOCALE)) chain.push(SOURCE_LOCALE)
  return chain
}

export type Tree = { [key: string]: string | Tree }

export function flatten(tree: Tree, prefix: string, out: Record<string, string> = {}): Record<string, string> {
  for (const [k, v] of Object.entries(tree)) {
    if (typeof v === 'string') out[`${prefix}.${k}`] = v
    else flatten(v, `${prefix}.${k}`, out)
  }
  return out
}

/** Text an administrator typed per language, e.g. the site name. */
export function pickLocalized(map: Record<string, string> | undefined, chain: readonly string[], siteDefault: string): string {
  if (!map) return ''
  for (const t of chain.slice(0, -1)) if (map[t]) return map[t]
  const near = negotiate([chain[0]], Object.keys(map).filter((k) => map[k]))
  if (near) return map[near]
  return map[siteDefault] || map[SOURCE_LOCALE] || Object.values(map).find(Boolean) || ''
}

const ACCENTS: Record<string, string> = {
  a: 'á', e: 'é', i: 'í', o: 'ó', u: 'ú', y: 'ý', A: 'Á', E: 'É', I: 'Í', O: 'Ó', U: 'Ú', c: 'ç', n: 'ñ', s: 'š', z: 'ž',
}

/** Accents, pads and brackets the literal parts of a parsed ICU message. */
export function pseudo<T extends { type: number }>(ast: T[]): T[] {
  let len = 0
  const walk = (nodes: any[]): any[] =>
    nodes.map((n) => {
      if (n.type === 0) {
        len += n.value.length
        return { ...n, value: n.value.replace(/[a-zA-Z]/g, (c: string) => ACCENTS[c] ?? c) }
      }
      if (n.options)
        return { ...n, options: Object.fromEntries(Object.entries<any>(n.options).map(([k, o]) => [k, { ...o, value: walk(o.value) }])) }
      if (n.children) return { ...n, children: walk(n.children) }
      return n
    })
  const body = walk(ast)
  const pad = '~'.repeat(Math.ceil(len * 0.3))
  return [{ type: 0, value: '⟦' }, ...body, { type: 0, value: `${pad}⟧` }] as unknown as T[]
}
