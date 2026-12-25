import { argbFromHex, Hct, hexFromArgb, SchemeTonalSpot } from '@material/material-color-utilities'
import { create } from 'zustand'

export type Mode = 'system' | 'light' | 'dark'

const ROLES = [
  'primary', 'onPrimary', 'primaryContainer', 'onPrimaryContainer', 'secondary', 'onSecondary', 'secondaryContainer', 'onSecondaryContainer',
  'tertiary', 'onTertiary', 'tertiaryContainer', 'onTertiaryContainer', 'error', 'onError', 'errorContainer', 'onErrorContainer',
  'surface', 'surfaceDim', 'surfaceBright', 'surfaceContainerLowest', 'surfaceContainerLow', 'surfaceContainer', 'surfaceContainerHigh',
  'surfaceContainerHighest', 'onSurface', 'onSurfaceVariant', 'outline', 'outlineVariant', 'inverseSurface', 'inverseOnSurface', 'inversePrimary',
] as const

/** CSS custom properties for every MD3 color role, derived from one seed. */
export function paletteCss(seed: string, dark: boolean): string {
  const scheme = new SchemeTonalSpot(Hct.fromInt(argbFromHex(seed)), dark, 0)
  return ROLES.map((r) => `--${r.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}:${hexFromArgb(scheme[r])}`).join(';')
}

const system = matchMedia('(prefers-color-scheme: dark)')

interface ThemeState {
  mode: Mode
  seed: string
  setMode(mode: Mode, origin?: { x: number; y: number }): void
  setSeed(seed: string): void
}

function apply({ mode, seed }: { mode: Mode; seed: string }) {
  const dark = mode === 'dark' || (mode === 'system' && system.matches)
  const root = document.documentElement
  const css = { light: paletteCss(seed, false), dark: paletteCss(seed, true) }
  root.dataset.theme = dark ? 'dark' : 'light'
  root.style.cssText = css[dark ? 'dark' : 'light']
  localStorage.setItem('kumo.palette', JSON.stringify(css)) // read by boot.js
}

export const useTheme = create<ThemeState>((set, get) => ({
  mode: (localStorage.getItem('kumo.theme') as Mode) || 'system',
  seed: '#3F6BD8',
  setMode(mode, origin) {
    const change = () => {
      localStorage.setItem('kumo.theme', mode)
      set({ mode })
      apply(get())
    }
    if (!origin || !document.startViewTransition || matchMedia('(prefers-reduced-motion: reduce)').matches) return change()
    // Reveal the new theme in a circle growing from the control.
    const root = document.documentElement
    root.classList.add('theme-reveal')
    const vt = document.startViewTransition(change)
    const { x, y } = origin
    const r = Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y))
    vt.ready.then(() =>
      root.animate({ clipPath: [`circle(0 at ${x}px ${y}px)`, `circle(${r}px at ${x}px ${y}px)`] },
        { duration: 550, easing: 'cubic-bezier(.2,0,0,1)', pseudoElement: '::view-transition-new(root)' }), () => {})
    vt.finished.finally(() => root.classList.remove('theme-reveal'))
  },
  setSeed(seed) {
    if (seed === get().seed && document.documentElement.style.cssText) return
    set({ seed })
    apply(get())
  },
}))

system.addEventListener('change', () => apply(useTheme.getState()))
