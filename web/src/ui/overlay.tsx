import { AnimatePresence, motion } from 'motion/react'
import { useEffect, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useI18n, type Msg } from '../i18n'
import { useSnacks } from '../lib/store'
import { bouncy, Button, Icon, IconButton, ripple, spring, type IconName } from './core'

const FOCUSABLE = 'button:not(:disabled), input:not(:disabled), select, textarea, a[href], [tabindex="0"]'

/** Traps focus inside a modal and gives it back afterwards. */
export function useModal(ref: React.RefObject<HTMLElement | null>, onClose: () => void) {
  const close = useRef(onClose)
  close.current = onClose
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null
    const el = ref.current!
    if (!el.contains(before)) (el.querySelector<HTMLElement>('[data-autofocus]') ?? el).focus()
    const key = (e: KeyboardEvent) => {
      const modals = document.querySelectorAll('[data-modal]')
      if (modals[modals.length - 1] !== el) return // only the topmost reacts
      if (e.key === 'Escape') {
        e.stopPropagation()
        close.current()
      } else if (e.key === 'Tab') {
        const all = [...el.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((n) => n.offsetParent)
        const [first, last] = [all[0], all[all.length - 1]]
        if (!first) e.preventDefault()
        else if (e.shiftKey && (document.activeElement === first || document.activeElement === el)) [last.focus(), e.preventDefault()]
        else if (!e.shiftKey && document.activeElement === last) [first.focus(), e.preventDefault()]
      }
    }
    document.addEventListener('keydown', key, true)
    return () => {
      document.removeEventListener('keydown', key, true)
      before?.focus?.()
    }
  }, [ref])
}

function DialogBody({ title, icon, children, actions, onClose, onSubmit, wide }: DialogProps) {
  const ref = useRef<HTMLFormElement>(null)
  useModal(ref, onClose)
  const submit = (e: FormEvent) => {
    e.preventDefault()
    onSubmit?.()
  }
  return (
    <motion.div className="scrim" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.2 }}
      onPointerDown={(e) => e.target === e.currentTarget && onClose()}>
      <motion.form ref={ref} data-modal role="dialog" aria-modal aria-label={title} tabIndex={-1} className={`dialog ${wide ? 'wide' : ''}`} onSubmit={submit} noValidate
        initial={{ y: 40, scale: 0.92, opacity: 0 }} animate={{ y: 0, scale: 1, opacity: 1 }} exit={{ y: 16, scale: 0.96, opacity: 0, transition: { duration: 0.15 } }} transition={spring}>
        {icon && <div className="dialog-icon"><Icon name={icon} /></div>}
        <h2 className={icon ? 'center' : ''}>{title}</h2>
        <div className="dialog-body">{children}</div>
        <div className="dialog-actions">{actions}</div>
      </motion.form>
    </motion.div>
  )
}

export interface DialogProps {
  title: string; icon?: IconName; children?: ReactNode; actions: ReactNode; onClose(): void; onSubmit?(): void; wide?: boolean
}

export function Dialog({ open, ...rest }: DialogProps & { open: boolean }) {
  return createPortal(<AnimatePresence>{open && <DialogBody key="d" {...rest} />}</AnimatePresence>, document.body)
}

export function ConfirmDialog({ open, title, body, action, busy, onConfirm, onClose }: {
  open: boolean; title: string; body: string; action: string; busy?: boolean; onConfirm(): void; onClose(): void
}) {
  const { t } = useI18n()
  return (
    <Dialog open={open} title={title} icon="delete_forever" onClose={onClose} onSubmit={onConfirm}
      actions={<><Button onClick={onClose} data-autofocus>{t('common.cancel')}</Button><Button variant="danger" type="submit" busy={busy}>{action}</Button></>}>
      <p>{body}</p>
    </Dialog>
  )
}

// ---- menus ----

export interface MenuItem { label: string; icon?: IconName; danger?: boolean; checked?: boolean; divider?: boolean; onSelect(): void }
export type Anchor = { x: number; y: number; align?: 'end' }

export const below = (el: Element, align?: 'end'): Anchor => {
  const r = el.getBoundingClientRect()
  return { x: align ? r.right : r.left, y: r.bottom + 4, align }
}

function MenuBody({ anchor, items, onClose, header }: { anchor: Anchor; items: MenuItem[]; onClose(): void; header?: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState({ left: 0, top: 0, origin: 'top left' })
  useModal(ref, onClose)
  useLayoutEffect(() => {
    const { offsetWidth: w, offsetHeight: h } = ref.current!
    let left = anchor.align ? anchor.x - w : anchor.x
    let top = anchor.y
    const right = left + w > innerWidth - 8
    const up = top + h > innerHeight - 8
    if (right) left = innerWidth - w - 8
    if (up) top = Math.max(8, innerHeight - h - 8)
    setPos({ left: Math.max(8, left), top, origin: `${up ? 'bottom' : 'top'} ${right || anchor.align ? 'right' : 'left'}` })
  }, [anchor, items.length])
  const move = (e: React.KeyboardEvent) => {
    const d = { ArrowDown: 1, ArrowUp: -1 }[e.key]
    if (!d) return
    e.preventDefault()
    const all = [...ref.current!.querySelectorAll<HTMLElement>('[role^=menuitem]')]
    const i = all.indexOf(document.activeElement as HTMLElement)
    all[(i + d + all.length) % all.length]?.focus()
  }
  return (
    <div className="menu-layer" onPointerDown={(e) => e.target === e.currentTarget && onClose()} onContextMenu={(e) => { e.preventDefault(); onClose() }}>
      <motion.div ref={ref} data-modal role="menu" tabIndex={-1} className="menu" onKeyDown={move}
        style={{ left: pos.left, top: pos.top, transformOrigin: pos.origin }}
        initial={{ opacity: 0, scale: 0.8 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0, scale: 0.94, transition: { duration: 0.1 } }} transition={bouncy}>
        {header}
        {items.map((it, i) => (
          <div key={it.label} style={{ display: 'contents' }}>
            {it.divider && <hr />}
            <button type="button" role={it.checked === undefined ? 'menuitem' : 'menuitemradio'} aria-checked={it.checked} className={`menu-item state ${it.danger ? 'danger' : ''}`}
              style={{ '--i': i } as React.CSSProperties} onPointerDown={ripple} onClick={() => { onClose(); it.onSelect() }}>
              {it.checked !== undefined ? <Icon name="check" size={20} className={it.checked ? '' : 'hidden'} /> : it.icon && <Icon name={it.icon} size={20} />}
              <span>{it.label}</span>
            </button>
          </div>
        ))}
      </motion.div>
    </div>
  )
}

export function Menu({ anchor, ...rest }: { anchor: Anchor | null; items: MenuItem[]; onClose(): void; header?: ReactNode }) {
  return createPortal(<AnimatePresence>{anchor && <MenuBody key="m" anchor={anchor} {...rest} />}</AnimatePresence>, document.body)
}

// ---- side sheet ----

export function Sheet({ open, title, onClose, children }: { open: boolean; title: string; onClose(): void; children: ReactNode }) {
  const { t } = useI18n()
  return (
    <AnimatePresence initial={false}>
      {open && (
        <motion.aside className="sheet" aria-label={title} initial={{ width: 0, opacity: 0 }} animate={{ width: 'var(--sheet)', opacity: 1 }} exit={{ width: 0, opacity: 0 }} transition={spring}>
          <div className="sheet-inner">
            <header><h2>{title}</h2><IconButton icon="close" label={t('common.close')} onClick={onClose} /></header>
            {children}
          </div>
        </motion.aside>
      )}
    </AnimatePresence>
  )
}

// ---- snackbar and tooltip, mounted once ----

export function SnackbarHost() {
  const { items, drop } = useSnacks()
  const { t, msg, error } = useI18n()
  return createPortal(
    <div className="snackbars" role="status" aria-live="polite">
      <AnimatePresence mode="popLayout">
        {items.map((s) => (
          <motion.div key={s.id} layout className="snackbar" initial={{ y: 60, scale: 0.9, opacity: 0 }} animate={{ y: 0, scale: 1, opacity: 1 }} exit={{ scale: 0.92, opacity: 0, transition: { duration: 0.15 } }} transition={bouncy}>
            <span>{s.msg ? msg(s.msg as Msg) : error(s.error)}</span>
            {s.action && <button type="button" className="snack-action" onClick={() => { s.action!.run(); drop(s.id) }}>{msg(s.action.label)}</button>}
            <button type="button" className="snack-close" aria-label={t('common.close')} onClick={() => drop(s.id)}><Icon name="close" size={20} /></button>
          </motion.div>
        ))}
      </AnimatePresence>
    </div>, document.body)
}

export function TooltipHost() {
  const [tip, setTip] = useState<{ text: string; x: number; y: number; up: boolean } | null>(null)
  useEffect(() => {
    let timer = 0
    const hide = () => {
      clearTimeout(timer)
      setTip(null)
    }
    const show = (e: Event) => {
      const el = (e.target as Element).closest?.<HTMLElement>('[data-tip]')
      hide()
      if (!el || (e.type === 'focusin' && !el.matches(':focus-visible'))) return
      timer = window.setTimeout(() => {
        if (!el.isConnected) return
        const r = el.getBoundingClientRect()
        const up = r.bottom + 44 > innerHeight
        setTip({ text: el.dataset.tip!, x: Math.min(innerWidth - 60, Math.max(60, r.left + r.width / 2)), y: up ? r.top - 6 : r.bottom + 6, up })
      }, 450)
    }
    const coarse = matchMedia('(hover: none)').matches
    const opts = { capture: true }
    if (!coarse) document.addEventListener('pointerover', show, opts)
    document.addEventListener('focusin', show, opts)
    document.addEventListener('pointerdown', hide, opts)
    document.addEventListener('keydown', hide, opts)
    return () => {
      hide()
      document.removeEventListener('pointerover', show, opts)
      document.removeEventListener('focusin', show, opts)
      document.removeEventListener('pointerdown', hide, opts)
      document.removeEventListener('keydown', hide, opts)
    }
  }, [])
  return createPortal(
    <AnimatePresence>
      {tip && (
        <motion.div key={tip.text + tip.x} aria-hidden className="tooltip" style={{ left: tip.x, top: tip.y, x: '-50%', y: tip.up ? '-100%' : 0 }}
          initial={{ opacity: 0, scale: 0.85 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0, transition: { duration: 0.08 } }} transition={bouncy}>{tip.text}</motion.div>
      )}
    </AnimatePresence>, document.body)
}
