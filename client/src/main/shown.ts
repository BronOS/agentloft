// What the left, bottom and right panels show, as plain rules (ADR 0053). A panel holds things in its strip's order (the
// daemon's layout) and shows up to three of them. What is shown is this window's own. A side adds what a person shows to
// what is there; the bottom switches to it, unless it is asked for beside the others.
// A thing is named by its key: `t6` a terminal, `v7` a plugin's view, `w8` a page, `r9` a room, `f5` a file.

import type { Layout, LayoutItem, Leaf, TabInfo, Zone } from '@agentloft/sdk/protocol.gen.ts'

export const SIDES: readonly Zone[] = ['left', 'bottom', 'right']

/** The most a panel shows at once. */
export const MAX_SHOWN = 3

export interface Panel {
  open: boolean
  /** What it shows, the one shown longest first. Hidden: what it comes back with. */
  on: readonly string[]
  /** Everything in it, in the strip's order. */
  keys: readonly string[]
}
export type Panels = Record<Zone, Panel>
export type Lists = Record<Zone, readonly string[]>

const NONE: Panel = { open: false, on: [], keys: [] }
export const NO_PANELS: Panels = { left: NONE, bottom: NONE, right: NONE }

/** What each panel of a layout holds, by key: of the terminals, those the window knows. */
export function listsOf(l: Layout, tabs: ReadonlyMap<number, TabInfo>): Lists {
  const of = (side: Zone) =>
    l[side].flatMap((d) => ('placement' in d ? [`v${d.placement}`] : 'page' in d ? [`w${d.page}`] : 'room' in d ? [`r${d.room}`] : 'file' in d ? [`f${d.file}`] : tabs.has(d.terminal) ? [`t${d.terminal}`] : []))
  return { left: of('left'), bottom: of('bottom'), right: of('right') }
}

/** The pane a key names. */
export function leafOfKey(key: string): Leaf {
  const id = Number(key.slice(1))
  return key[0] === 't' ? id : key[0] === 'v' ? { view: id } : key[0] === 'w' ? { page: id } : key[0] === 'r' ? { room: id } : { file: id }
}

/** The same, as a move names it. */
export function itemOfKey(key: string): LayoutItem {
  const l = leafOfKey(key)
  return typeof l === 'number' ? { kind: 'terminal', terminal: l } : 'view' in l ? { kind: 'view', placement: l.view } : 'page' in l ? { kind: 'page', page: l.page } : 'room' in l ? { kind: 'room', room: l.room } : { kind: 'file', file: l.file }
}

/** What a panel draws, in the strip's order. */
export const drawn = (p: Panel): string[] => (p.open ? p.keys.filter((k) => p.on.includes(k)) : [])

/** The panel a thing is in. */
export const sideOf = (l: Lists | Panels, key: string): Zone | null => SIDES.find((s) => ('open' in l[s] ? l[s].keys : l[s]).includes(key)) ?? null

/** Shows `key` with what is there (`beside`; at a side always), else alone. Hidden, a panel opens on it alone.
 * `dropped`: what made room for it. */
export function show(side: Zone, p: Panel, key: string, beside = false): { panel: Panel; dropped: string | null } {
  if (!p.open || (side === 'bottom' && !beside)) return { panel: { ...p, open: true, on: [key] }, dropped: null }
  const on = [...p.on.filter((k) => k !== key && p.keys.includes(k)), key]
  const dropped = on.length > MAX_SHOWN ? on[0]! : null
  return { panel: { ...p, on: dropped === null ? on : on.slice(1) }, dropped }
}

/** Hides one thing; hiding the last one hides the panel, which then comes back with it. */
export function hide(p: Panel, key: string): Panel {
  const on = p.on.filter((k) => k !== key)
  return on.length ? { ...p, on } : { ...p, open: false }
}

/** Hides a panel, or brings it back with what it showed, else with its first thing. */
export function setOpen(p: Panel, open: boolean): Panel {
  if (!open || p.on.length || !p.keys.length) return { ...p, open }
  return { ...p, open, on: [p.keys[0]!] }
}

/** The panel once it holds `keys`. When nothing it showed is left, the bottom shows the neighbour of what went and a
 * side hides. One opened while empty shows what comes into it. */
export function settle(side: Zone, p: Panel, keys: readonly string[]): Panel {
  if (keys.length === p.keys.length && keys.every((k, i) => k === p.keys[i])) return p
  const on = p.on.filter((k) => keys.includes(k))
  if (on.length || !p.open) return { ...p, on, keys }
  if (!keys.length) return { open: p.keys.length === 0, on, keys }
  if (!p.keys.length) return { ...p, on: [keys.at(-1)!], keys }
  if (side !== 'bottom') return { open: false, on, keys }
  const at = p.keys.indexOf(p.on.at(-1) ?? '')
  const next = p.keys.slice(at + 1).find((k) => keys.includes(k)) ?? p.keys.slice(0, Math.max(at, 0)).findLast((k) => keys.includes(k)) ?? keys[0]!
  return { ...p, on: [next], keys }
}

/** A move on its way to the daemon: drawn at once, until a layout holds it. */
export interface Move {
  key: string
  to: Zone
  /** In front of this one; null: last. */
  before: string | null
  /** The layout's `rev` that holds it, once the daemon answered. */
  rev?: number
}

/** `lists` with `m` made. A thing no panel holds any more stays gone. */
export function moved(lists: Lists, m: Pick<Move, 'key' | 'to' | 'before'>): Lists {
  if (sideOf(lists, m.key) === null) return lists
  const without = { left: [...lists.left], bottom: [...lists.bottom], right: [...lists.right] }
  for (const s of SIDES) without[s] = without[s].filter((k) => k !== m.key)
  const at = m.before === null ? -1 : without[m.to].indexOf(m.before)
  without[m.to].splice(at < 0 ? without[m.to].length : at, 0, m.key)
  return without
}

/** Whether a drop in front of `before` in `to` leaves everything as it is. */
export function staysPut(lists: Lists, key: string, to: Zone, before: string | null): boolean {
  const l = lists[to]
  const at = l.indexOf(key)
  return at >= 0 && (before === key || (l[at + 1] ?? null) === before)
}

/** The parts of a panel its shown things take, together 1. One without a size of its own gets the mean of the others'. */
export function shares(keys: readonly string[], saved: Readonly<Record<string, number>>): number[] {
  const had = keys.flatMap((k) => saved[k] ?? [])
  const mean = had.length ? had.reduce((a, b) => a + b, 0) / had.length : 1
  const parts = keys.map((k) => saved[k] ?? mean)
  const all = parts.reduce((a, b) => a + b, 0)
  return parts.map((p) => p / all)
}

/** The parts once the line after the `i`th sits at `at` (0 to 1 along the panel); both sides of it keep `min`. */
export function resized(parts: readonly number[], i: number, at: number, min: number): number[] {
  const start = parts.slice(0, i).reduce((a, b) => a + b, 0)
  const both = parts[i]! + parts[i + 1]!
  const least = Math.min(min, both / 2)
  const first = Math.min(both - least, Math.max(least, at - start))
  return parts.map((p, j) => (j === i ? first : j === i + 1 ? both - first : p))
}

const terminal = (key: string) => key.startsWith('t')

/** A place on the screen for each thing shown, by key. A terminal that takes over from another one keeps its place, so
 * the one view goes on and nothing typed during the switch is lost; everything else has a place of its own. */
export function places(was: ReadonlyMap<string, number>, keys: readonly string[]): Map<string, number> {
  const freed = [...was].flatMap(([k, n]) => (terminal(k) && !keys.includes(k) ? [n] : []))
  let next = Math.max(0, ...was.values()) + 1
  const out = new Map<string, number>()
  for (const k of keys) out.set(k, was.get(k) ?? (terminal(k) ? freed.shift() : undefined) ?? next++)
  return out
}
