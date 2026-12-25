import { create } from 'zustand'
import type { Msg } from '../i18n'

export interface Snack { id: number; msg?: Msg; error?: unknown; action?: { label: Msg; run: () => void } }

let seq = 0
export const useSnacks = create<{ items: Snack[]; drop(id: number): void }>((set) => ({
  items: [],
  drop: (id) => set((s) => ({ items: s.items.filter((i) => i.id !== id) })),
}))

function push(s: Omit<Snack, 'id'>) {
  const id = ++seq
  useSnacks.setState({ items: [{ ...s, id }] }) // MD3: one snackbar at a time
  setTimeout(() => useSnacks.getState().drop(id), s.action ? 8000 : 5000)
}
export const notify = (msg: Msg, action?: Snack['action']) => push({ msg, action })
export const notifyError = (error: unknown) => push({ error })

export type SortKey = 'name' | 'modified' | 'size'
interface Prefs { view: 'grid' | 'list'; sort: SortKey; desc: boolean; set(p: Partial<Omit<Prefs, 'set'>>): void }
const saved = (() => {
  try {
    return JSON.parse(localStorage.getItem('kumo.prefs') ?? '{}')
  } catch {
    return {}
  }
})()
export const usePrefs = create<Prefs>((set, get) => ({
  view: 'grid', sort: 'name', desc: false, ...saved,
  set(p) {
    set(p)
    const { view, sort, desc } = get()
    localStorage.setItem('kumo.prefs', JSON.stringify({ view, sort, desc }))
  },
}))
