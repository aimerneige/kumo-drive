import { animate, motion, useMotionValue, useReducedMotion, useTransform } from 'motion/react'
import { useEffect, type ReactNode } from 'react'

// MD3 Expressive shapes as polar curves r(θ) = 1 + a·cos(nθ). Sampling every
// shape at the same angles makes any two of them morph point by point.
const POINTS = 120
const SHAPES = [
  { n: 4, a: 0.13 }, // clover
  { n: 9, a: 0.055 }, // cookie
  { n: 2, a: 0.16 }, // pill
  { n: 5, a: 0.09 }, // soft pentagon
  { n: 12, a: 0.045 }, // sunny
  { n: 3, a: 0.1 }, // soft triangle
]

const radii = SHAPES.map(({ n, a }) =>
  Array.from({ length: POINTS }, (_, i) => (1 + a * Math.cos((i / POINTS) * Math.PI * 2 * n)) / (1 + a)))

export function shapePath(t: number): string {
  const i = Math.floor(t)
  const [from, to] = [radii[i % SHAPES.length], radii[(i + 1) % SHAPES.length]]
  const k = t - i
  let d = ''
  for (let p = 0; p < POINTS; p++) {
    const r = 48 * (from[p] + (to[p] - from[p]) * k)
    const th = (p / POINTS) * Math.PI * 2
    d += `${p ? 'L' : 'M'}${(50 + r * Math.cos(th)).toFixed(2)} ${(50 + r * Math.sin(th)).toFixed(2)}`
  }
  return d + 'Z'
}

/** A shape that keeps springing into the next one while turning. */
export function MorphShape({ size, className, start = 0, period = 0.9, children }: {
  size: number | string; className?: string; start?: number; period?: number; children?: ReactNode
}) {
  const still = useReducedMotion()
  const t = useMotionValue(start)
  const d = useTransform(t, shapePath)
  const rotate = useTransform(t, (v) => v * 50)
  useEffect(() => {
    if (still) return
    let live = true
    ;(async () => {
      for (let i = start; live; i++) {
        if (i >= start + SHAPES.length) t.set((i = start)) // same shape, so the jump is invisible
        await animate(t, i + 1, { type: 'spring', duration: period, bounce: 0.25, restDelta: 0.005 })
      }
    })()
    return () => {
      live = false
      t.stop()
    }
  }, [still, start, period, t])
  return (
    <span className={`morph ${className ?? ''}`} style={{ width: size, height: size }}>
      <motion.svg viewBox="0 0 100 100" style={{ rotate }} aria-hidden>
        <motion.path d={d} fill="currentColor" />
      </motion.svg>
      {children && <span className="morph-content">{children}</span>}
    </span>
  )
}
