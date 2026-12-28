// Where each panel is now (ADR 0054), worked out from sizes alone: beside the centre, over it, or away (no room for it: only
// its strip stays). The centre keeps a minimum size, so the right panel makes room first, then the left one, by width; the
// bottom one by height. A pinned panel never does. On a phone nothing fits beside: one thing at a time covers the centre.
// Nothing here is kept: an away panel is still an open one (shown.ts), and comes back by itself.
// The numbers are the stylesheet's (frame.css).

import type { Zone } from '@agentloft/sdk/protocol.gen.ts'
import { SIDES } from './shown.ts'

/** A window narrower than this is a phone's. */
export const PHONE = 600
const GAP = 8
/** What a strip takes from the window's edge; without one there is a gap. */
const STRIP: Record<Zone, number> = { left: 44, bottom: 42, right: 44 }
/** The least a side panel takes beside its strip. */
const LEAST_SIDE = 160

/** The window, in CSS pixels; `head`: what its title row and the tabs take of its height, wherever the tabs are. */
export interface Size {
  width: number
  height: number
  head: number
}

/** The least the centre keeps for the tab on show, in CSS pixels: the tabs over it are not part of it. `on`: whether panels make room for it at all. */
export interface Least {
  on: boolean
  width: number
  height: number
}

export type Where = 'beside' | 'over' | 'away'

/** What the places are worked out from. */
export interface Sizing {
  size: Size
  least: Least
  /** Where each panel's line sits along the window, 0 to 1: the left one's from the left, the others' from there too, or
   * from the top. */
  at: Readonly<Record<Zone, number>>
  /** The panels that hold something: each has its strip. */
  strips: ReadonlySet<Zone>
  /** The panels that show something, whether there is room for them or not. */
  open: ReadonlySet<Zone>
  pins: ReadonlySet<Zone>
  /** The panel the person has over the centre. */
  over: Zone | null
}

/** Where each open panel is; null: hidden. */
export type Fit = Record<Zone, Where | null>

export const isPhone = (s: Size) => s.width < PHONE

/** The part of the window a panel, its strip included, takes. */
export const part = (side: Zone, at: number) => (side === 'left' ? at : 1 - at)

/** The pixels between the window's edge and the centre. */
function takes(s: Sizing, side: Zone, beside: boolean): number {
  const edge = s.strips.has(side) ? STRIP[side] : GAP
  if (!beside) return edge
  const panel = part(side, s.at[side]) * (side === 'bottom' ? s.size.height : s.size.width)
  return (side === 'bottom' ? panel : Math.max(panel, edge + LEAST_SIDE)) + GAP
}

/** What the centre would have along `side`'s way with these beside it, less what it must keep. A fraction of a pixel, from
 * a line dragged to the very end of what is allowed, is not too little. */
function spare(s: Sizing, side: Zone, beside: ReadonlySet<Zone>): number {
  const of = (x: Zone) => takes(s, x, beside.has(x))
  return (side === 'bottom' ? s.size.height - s.size.head - of('bottom') - s.least.height : s.size.width - of('left') - of('right') - s.least.width) + 0.5
}

export function fit(s: Sizing): Fit {
  const phone = isPhone(s.size)
  const beside = new Set<Zone>(phone ? [] : s.open)
  if (s.least.on) for (const side of ['right', 'left', 'bottom'] as const) if (beside.has(side) && !s.pins.has(side) && spare(s, side, beside) < 0) beside.delete(side)
  const where = (side: Zone): Where | null => {
    if (phone ? s.over === side : s.over === side && s.open.has(side) && !beside.has(side)) return 'over'
    return !s.open.has(side) ? null : beside.has(side) ? 'beside' : 'away'
  }
  return Object.fromEntries(SIDES.map((side) => [side, where(side)])) as Fit
}

/** Where a panel's line sits by default: a panel and its strip take 28% of the window, the left one less in a wide one. */
export const AT: Readonly<Record<Zone, number>> = { left: 0.28, bottom: 0.72, right: 0.72 }
/** What the left panel starts with at most, in pixels: a list, as the tree of files is, needs no more, and a page that comes
 * by itself then has room at the right in most windows. */
const LEFT_START = 260

/** Where a panel's line sits in a window this wide until the person moves it. */
export const startAt = (side: Zone, width: number): number => (side === 'left' ? Math.min(AT.left, Math.max(0.1, (LEFT_START + STRIP.left) / width)) : AT[side])

/** How far a panel's line may go: 10% to 60% of the window for the panel and its strip. Beside the centre and not pinned,
 * only until the centre is at its minimum. */
export function lineAt(s: Sizing, side: Zone, at: number): number {
  let most = 0.6
  const now = fit(s)
  if (s.least.on && now[side] === 'beside' && !s.pins.has(side)) {
    const beside = new Set(SIDES.filter((x) => now[x] === 'beside'))
    const free = spare({ ...s, at: { ...s.at, [side]: side === 'left' ? 0 : 1 } }, side, beside) - 0.5
    const long = side === 'bottom' ? s.size.height : s.size.width
    // A side panel at its least width takes that already, whatever its line says.
    const least = side === 'bottom' ? 0 : (s.strips.has(side) ? STRIP[side] : GAP) + LEAST_SIDE
    most = Math.min(most, Math.max(0.1, (free + least) / long))
  }
  const p = Math.min(most, Math.max(0.1, part(side, at)))
  return side === 'left' ? p : 1 - p
}
