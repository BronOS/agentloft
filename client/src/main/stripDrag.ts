// Dragging an icon along its strip or to another panel's. The icon stays in its place, unseen, and a copy follows the
// pointer; a line says where it would land. While a drag is on, a panel with nothing in it shows a place to drop on
// (`.pzone`), and a strip under the pointer wins over it. Esc puts everything back.
// The pages under the way (a plugin's, a site's, the desktop app's `<webview>`) would swallow the pointer's events, so
// from the press on they take none (frame.css, `strip-press`), and the drag has the pointer captured.

import type { Zone } from '@agentloft/sdk/protocol.gen.ts'

/** Where an icon would land: in front of `before` (null: last) in the panel `to`. */
export interface Drop {
  to: Zone
  before: string | null
}

const SLOP = 5
/** How far beside a strip still counts as over it. */
const PAD = 14
/** How near a full strip's end the pointer scrolls it. */
const EDGE = 26

interface Over extends Drop {
  el: HTMLElement
  flat: boolean
  next: HTMLElement | undefined
  last: HTMLElement | undefined
}

/** What scrolls a strip: itself, or on a phone the row all of them are in. */
export const scroller = (strip: HTMLElement): HTMLElement => strip.closest<HTMLElement>('.strips') ?? strip

const strips = () => [...document.querySelectorAll<HTMLElement>('.pstrip[data-side]'), ...document.querySelectorAll<HTMLElement>('.pzone[data-side]')]

function find(x: number, y: number, key: string): Over | null {
  for (const el of strips()) {
    const r = el.getBoundingClientRect()
    if (x < r.left - PAD || x > r.right + PAD || y < r.top - PAD || y > r.bottom + PAD) continue
    const flat = el.getAttribute('aria-orientation') !== 'vertical'
    const others = [...el.querySelectorAll<HTMLElement>('[data-key]')].filter((o) => o.dataset.key !== key)
    const next = others.find((o) => {
      const q = o.getBoundingClientRect()
      return flat ? x < q.left + q.width / 2 : y < q.top + q.height / 2
    })
    return { to: el.dataset.side as Zone, before: next?.dataset.key ?? null, el, flat, next, last: others.at(-1) }
  }
  return null
}

/** Starts at a press on an icon. `lift`: the pointer has moved far enough. `stays`: whether a drop changes nothing.
 * `done`: the icon is let go, with where it lands; null: nowhere, or as it was. */
export function startDrag(
  e: { button: number; isPrimary: boolean; pointerId: number; clientX: number; clientY: number; currentTarget: HTMLElement },
  o: { lift(): void; stays(d: Drop): boolean; done(d: Drop | null): void },
): void {
  if (e.button !== 0 || !e.isPrimary) return
  const icon = e.currentTarget
  const key = icon.dataset.key!
  const root = document.documentElement
  let live = false
  let over: Over | null = null
  const ghost = document.createElement('div')
  const mark = document.createElement('div')
  root.classList.add('strip-press')

  const lift = () => {
    live = true
    icon.setPointerCapture(e.pointerId)
    root.classList.add('strip-drag')
    const r = icon.getBoundingClientRect()
    ghost.className = `pstrip pghost ${icon.closest<HTMLElement>('.pstrip')?.dataset.side ?? ''}`
    ghost.setAttribute('aria-hidden', 'true')
    ghost.inert = true
    Object.assign(ghost.style, { left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px` })
    const copy = icon.cloneNode(true) as HTMLElement
    for (const a of ['data-key', 'id', 'interestfor', 'title', 'aria-label']) copy.removeAttribute(a)
    ghost.append(copy)
    mark.className = 'pmark'
    mark.hidden = true
    document.body.append(ghost, mark)
    icon.classList.add('lifted')
    o.lift()
  }
  const draw = () => {
    for (const z of document.querySelectorAll('.pzone')) z.classList.toggle('over', z === over?.el)
    const by = over?.next ?? over?.last
    mark.hidden = !over || !by || o.stays(over)
    if (!over || !by || mark.hidden) return
    const r = by.getBoundingClientRect()
    const at = over.next ? (over.flat ? r.left : r.top) - 3 : (over.flat ? r.right : r.bottom) + 1
    Object.assign(mark.style, over.flat ? { left: `${at}px`, top: `${r.top}px`, width: '2px', height: `${r.height}px` } : { left: `${r.left}px`, top: `${at}px`, width: `${r.width}px`, height: '2px' })
  }
  const move = (ev: PointerEvent) => {
    if (ev.pointerId !== e.pointerId) return
    // Closed meanwhile, here or elsewhere: nothing left to drag.
    if (!icon.isConnected) return end(null)
    const [dx, dy] = [ev.clientX - e.clientX, ev.clientY - e.clientY]
    if (!live) {
      if (Math.hypot(dx, dy) < SLOP) return
      lift()
    }
    ghost.style.translate = `${dx}px ${dy}px`
    over = find(ev.clientX, ev.clientY, key)
    if (over) {
      const box = scroller(over.el)
      const r = box.getBoundingClientRect()
      const [from, to, at] = over.flat ? [r.left, r.right, ev.clientX] : [r.top, r.bottom, ev.clientY]
      const by = at < from + EDGE ? -10 : at > to - EDGE ? 10 : 0
      if (by) box.scrollBy(over.flat ? by : 0, over.flat ? 0 : by)
    }
    draw()
  }
  const end = (d: Drop | null) => {
    removeEventListener('pointermove', move)
    removeEventListener('pointerup', up)
    removeEventListener('pointercancel', cancel)
    removeEventListener('keydown', esc, true)
    root.classList.remove('strip-press', 'strip-drag')
    ghost.remove()
    mark.remove()
    icon.classList.remove('lifted')
    if (live) o.done(d && !o.stays(d) ? { to: d.to, before: d.before } : null)
  }
  const up = (ev: PointerEvent) => void (ev.pointerId === e.pointerId && end(live ? find(ev.clientX, ev.clientY, key) : null))
  const cancel = (ev: PointerEvent) => void (ev.pointerId === e.pointerId && end(null))
  const esc = (ev: KeyboardEvent) => {
    if (ev.key !== 'Escape' || !live) return
    // Only the drag's: Esc in the window means something else to an overlay or a terminal.
    ev.preventDefault()
    ev.stopPropagation()
    end(null)
  }
  addEventListener('pointermove', move)
  addEventListener('pointerup', up)
  addEventListener('pointercancel', cancel)
  addEventListener('keydown', esc, true)
}
