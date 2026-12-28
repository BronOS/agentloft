// The line between two parts that a person can move: dragged, moved with the arrow keys, put back by a double click
// (a split's line evens out; a panel's goes back to its default size).
// `at` is where it sits along its parent, from 0 to 1. Sizes are this window's own: a move only calls `set`, nothing
// is sent, and the caller keeps the value (sizes.ts).

import { useRef, type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react'

const MIN = 0.1
const MAX = 0.9
const STEP = 0.05

const clamp = (at: number) => Math.min(MAX, Math.max(MIN, at))

function onLostPointerCapture(e: PointerEvent<HTMLDivElement>) {
  e.currentTarget.classList.remove('drag')
  document.body.classList.remove('resizing', 'h', 'v')
}

/** `axis`: how the two parts sit, `row` side by side (a vertical line), `column` one above the other. */
/** `reset`: where a double click or Enter puts it; a split evens out by default. */
export function Splitter(p: {
  axis: 'row' | 'column'
  at: number
  set(at: number): void
  label: string
  reset?: number | (() => number)
  /** The panel it belongs to, for the stylesheet to place it; `over`: that one is over the centre. */
  side?: string
  over?: boolean
  style?: CSSProperties
}): ReactNode {
  const { axis, set, label, reset = 0.5 } = p
  const at = clamp(p.at)
  const ref = useRef<HTMLDivElement>(null)
  const across = axis === 'row'
  const now = Math.round(at * 100)
  const to = (v: number) => set(clamp(v))
  const start = () => (typeof reset === 'number' ? reset : reset())

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = across ? { ArrowLeft: -STEP, ArrowRight: STEP }[e.key] : { ArrowUp: -STEP, ArrowDown: STEP }[e.key]
    let next: number | null = step === undefined ? null : at + step
    if (e.key === 'Home') next = MIN
    else if (e.key === 'End') next = MAX
    else if (e.key === 'Enter') next = start()
    if (next === null) return
    e.preventDefault()
    to(next)
  }

  /** Where the pointer is along the parent, as a fraction. */
  const fraction = (e: PointerEvent<HTMLDivElement>): number | null => {
    const box = ref.current?.parentElement?.getBoundingClientRect()
    if (!box) return null
    const span = across ? box.width : box.height
    return span > 0 ? ((across ? e.clientX - box.left : e.clientY - box.top) / span) : null
  }

  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return
    e.preventDefault()
    e.currentTarget.setPointerCapture(e.pointerId)
    e.currentTarget.classList.add('drag')
    document.body.classList.add('resizing', across ? 'h' : 'v')
  }
  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    if (!e.currentTarget.hasPointerCapture(e.pointerId)) return
    const f = fraction(e)
    if (f !== null) to(f)
  }
  return (
    // A separator with a value is a widget (the ARIA window splitter pattern): it takes focus and its keys. An <hr>
    // cannot hold focus or a value.
    <div
      ref={ref}
      className={p.over ? 'sep over' : 'sep'}
      style={p.style}
      // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- a focusable separator with a value, see above
      role="separator"
      // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- a focusable separator is interactive
      tabIndex={0}
      aria-orientation={across ? 'vertical' : 'horizontal'}
      aria-label={label}
      data-side={p.side}
      aria-valuemin={MIN * 100}
      aria-valuemax={MAX * 100}
      aria-valuenow={now}
      aria-valuetext={`${now} percent`}
      title={reset === 0.5 ? 'Drag to resize · double-click to make them equal' : 'Drag to resize · double-click to reset'}
      onKeyDown={onKeyDown}
      onDoubleClick={() => to(start())}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onLostPointerCapture={onLostPointerCapture}
    />
  )
}
