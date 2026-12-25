import { motion } from 'motion/react'
import { useId, type ButtonHTMLAttributes, type InputHTMLAttributes, type PointerEvent, type ReactNode } from 'react'
import { useI18n } from '../i18n'
import { icons } from './icons.gen'
import { MorphShape } from './shapes'

export type IconName = keyof typeof icons
export const spring = { type: 'spring', stiffness: 480, damping: 34 } as const
export const bouncy = { type: 'spring', stiffness: 520, damping: 24 } as const

export function Icon({ name, size = 24, className }: { name: IconName; size?: number; className?: string }) {
  return (
    <svg className={`icon ${className ?? ''}`} width={size} height={size} viewBox="0 -960 960 960" aria-hidden>
      <path d={icons[name]} />
    </svg>
  )
}

/** Spawns an ink ripple at the pointer. Attach as onPointerDown. */
export function ripple(e: PointerEvent<HTMLElement>) {
  if (e.button !== 0) return
  const el = e.currentTarget
  const box = el.getBoundingClientRect()
  const r = Math.hypot(box.width, box.height)
  const ink = document.createElement('span')
  ink.className = 'ink'
  ink.style.cssText = `width:${r * 2}px;height:${r * 2}px;left:${e.clientX - box.left - r}px;top:${e.clientY - box.top - r}px`
  const wrap = document.createElement('span')
  wrap.className = 'ink-wrap'
  wrap.append(ink)
  el.append(wrap)
  const end = () => {
    wrap.classList.add('out')
    setTimeout(() => wrap.remove(), 400)
  }
  addEventListener('pointerup', end, { once: true })
  addEventListener('pointercancel', end, { once: true })
}

type BtnProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: 'filled' | 'tonal' | 'outlined' | 'text' | 'danger'
  icon?: IconName
  busy?: boolean
}

export function Button({ variant = 'text', icon, busy, children, className, disabled, ...rest }: BtnProps) {
  return (
    <button type="button" {...rest} disabled={disabled || busy} onPointerDown={ripple} className={`btn btn-${variant} state ${className ?? ''}`}>
      {busy ? <MorphShape size={20} period={0.6} /> : icon && <Icon name={icon} size={20} />}
      <span>{children}</span>
    </button>
  )
}

export function IconButton({ icon, label, selected, className, size, ...rest }: Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'children'> & {
  icon: IconName; label: string; selected?: boolean; size?: 'small'
}) {
  return (
    <button type="button" aria-label={label} data-tip={label} aria-pressed={selected} {...rest} onPointerDown={ripple}
      className={`icon-btn state ${selected ? 'selected' : ''} ${size ?? ''} ${className ?? ''}`}>
      <Icon name={icon} size={size ? 20 : 24} />
    </button>
  )
}

export function Checkbox({ checked, mixed, label, onChange }: { checked: boolean; mixed?: boolean; label: string; onChange(v: boolean): void }) {
  return (
    <button type="button" role="checkbox" aria-checked={mixed ? 'mixed' : checked} aria-label={label} className="checkbox state"
      onPointerDown={ripple} onClick={(e) => { e.stopPropagation(); onChange(!checked) }} onDoubleClick={(e) => e.stopPropagation()}>
      <span className="box">
        <svg viewBox="0 0 18 18"><path d={mixed ? 'M4 9H14' : 'M4 9.2 7.6 12.8 14.2 5.6'} pathLength={1} /></svg>
      </span>
    </button>
  )
}

export function Switch({ checked, label, hint, onChange }: { checked: boolean; label: string; hint?: string; onChange(v: boolean): void }) {
  const id = useId()
  return (
    <div className="switch-row">
      <label htmlFor={id}>{label}{hint && <small>{hint}</small>}</label>
      <button id={id} type="button" role="switch" aria-checked={checked} className="switch" onClick={() => onChange(!checked)}>
        <span className="thumb"><Icon name="check" size={16} /></span>
      </button>
    </div>
  )
}

export function Segmented<T extends string>({ value, options, label, onChange }: {
  value: T; label: string; options: { value: T; label: string; icon?: IconName; iconOnly?: boolean }[]
  onChange(v: T, e: { clientX: number; clientY: number }): void
}) {
  const id = useId()
  return (
    <div className="segmented" role="radiogroup" aria-label={label}>
      {options.map((o) => (
        <button key={o.value} type="button" role="radio" aria-checked={o.value === value} aria-label={o.label} data-tip={o.iconOnly ? o.label : undefined}
          className="state" onPointerDown={ripple} onClick={(e) => onChange(o.value, e)}>
          {o.value === value && <motion.span layoutId={id} className="seg-pill" transition={spring} />}
          {o.icon && <Icon name={o.icon} size={20} />}
          {!o.iconOnly && <span>{o.label}</span>}
        </button>
      ))}
    </div>
  )
}

export function Avatar({ name, id, size = 32 }: { name: string; id: number; size?: number }) {
  const first = [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(name)][0]?.segment ?? '?'
  return <span className={`avatar c${id % 4}`} style={{ width: size, height: size, fontSize: size * 0.45 }} aria-hidden translate="no">{first.toUpperCase()}</span>
}

export function Loading({ size = 56 }: { size?: number }) {
  const { t } = useI18n()
  return (
    <div className="loading" role="status" aria-label={t('common.loading')}><MorphShape size={size} period={0.65} /></div>
  )
}

/** MD3 Expressive linear progress: the active part is a travelling wave. */
export function WavyProgress({ value, moving = true, label }: { value: number; moving?: boolean; label: string }) {
  const v = Math.min(1, Math.max(0, value))
  return (
    <div className={`wavy ${moving && v < 1 ? 'moving' : ''}`} role="progressbar" aria-label={label} aria-valuenow={Math.round(v * 100)}>
      <div className="wavy-active" style={{ width: `${v * 100}%` }}><i /></div>
      <div className="wavy-track" />
    </div>
  )
}

export function Meter({ value, label }: { value: number; label: string }) {
  const v = Math.min(1, Math.max(0, value))
  return (
    <div className={`meter ${v > 0.9 ? 'high' : ''}`} role="meter" aria-label={label} aria-valuenow={Math.round(v * 100)}>
      <motion.i initial={{ width: 0 }} animate={{ width: `${Math.max(v * 100, v > 0 ? 1.5 : 0)}%` }} transition={{ type: 'spring', duration: 1, bounce: 0.15 }} />
    </div>
  )
}

export function TextField({ label, hint, error, trailing, className, ...rest }: InputHTMLAttributes<HTMLInputElement> & {
  label: string; hint?: ReactNode; error?: string; trailing?: ReactNode
}) {
  const id = useId()
  return (
    <div className={`field ${error ? 'has-error' : ''} ${className ?? ''}`}>
      <div className="field-box">
        <input id={id} placeholder=" " aria-invalid={!!error} aria-describedby={`${id}-h`} {...rest} />
        <label htmlFor={id}>{label}</label>
        <fieldset aria-hidden><legend><span>{label}</span></legend></fieldset>
        {trailing}
      </div>
      {(error || hint) && <div id={`${id}-h`} className="field-hint">{error || hint}</div>}
    </div>
  )
}

export function Select({ label, value, options, onChange }: {
  label: string; value: string; onChange(v: string): void
  /** `raw` marks labels that are not translatable, such as language names. */
  options: { value: string; label: string; raw?: boolean }[]
}) {
  const id = useId()
  return (
    <div className="field select">
      <div className="field-box">
        <select id={id} value={value} onChange={(e) => onChange(e.target.value)}>
          {options.map((o) => <option key={o.value} value={o.value} translate={o.raw ? 'no' : undefined}>{o.label}</option>)}
        </select>
        <label htmlFor={id}>{label}</label>
        <fieldset aria-hidden><legend><span>{label}</span></legend></fieldset>
        <Icon name="keyboard_arrow_down" />
      </div>
    </div>
  )
}
