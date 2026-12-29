// One window's own view of its project's layout: the selected tab, the member each group or split shows, and the pane
// chosen. The layout is shared by every window; this is not, and nothing in it is sent.
//
// `focused` is the pane chosen, and it stays when the keys go elsewhere: who gets the keys is the focus controller's.
// A layout change (from this window or another) keeps the selected tab; a tab that is gone because it became another
// one (split, joined a group, left with one member) is followed through its terminals, the chosen pane first. A tab
// that is gone for good gives way to the next tab of the old order, else the previous. A group's or split's shown
// member follows the same rule within it. A split's shown member is the one its pane was last chosen in, so going back
// to the tab chooses that pane again.

import type { FileId, Item, Layout as Full, NodeId, PageId, RoomId, PlacementId, Top } from './protocol.gen.ts'
import { filesOf, keyOf, pagesOf, panes, placements, topOf, topOfFile, topOfPage, topOfRoom, topOfView } from './layout.ts'

/** What a view reads of a layout: the protocol's, or one of terminals only. */
type Layout = Pick<Full, 'main' | 'left' | 'right' | 'bottom' | 'overlays'>

export interface ClientView {
  /** The key of the selected tab (see `keyOf`); null when the tab row is empty. */
  readonly selected: string | null
  /** For a group or split, by its id: the key of the member it shows. A missing one shows its first. */
  readonly shown: Readonly<Record<NodeId, string>>
  /** The terminal chosen: in the selected tab, or in a panel or the stack; null while a plugin view or a page is chosen. */
  readonly focused: number | null
  /** The terminal on show: of those the selected tab draws, the one chosen last, also while a panel, the stack or a pane
   * with no terminal is chosen; null when it draws none. */
  readonly shownTab: number | null
  /** Called after each change of the four above; answers a function that stops it. */
  onChange(cb: () => void): () => void
  /** Picks the tab, the group's member and the pane that hold `terminal`; for a panel's or the stack's, the pane. */
  show(terminal: number): void
  /** Picks the tab and the group's member that hold the view `placement` in the tab row. */
  showView(placement: PlacementId): void
  /** As `showView`, for the Browser's page `page`. */
  showPage(page: PageId): void
  /** As `showView`, for the room `room`. */
  showRoom(room: RoomId): void
  /** As `showView`, for the open file `file`. */
  showFile(file: FileId): void
}

export interface ViewOptions {
  layout(): Layout
  onLayout(cb: () => void): () => void
  /** The terminal to show first (the window's address names it). */
  start: number | null
  /** What this device last saw of this project; used where `start` names nothing. */
  restore?: { shown: Record<NodeId, string>; focused: number | null }
  /** A terminal that sits somewhere else than before (another split, group, the tab row, a panel or the stack). */
  moved(terminal: number): void
}

type Node = Extract<Top | Item, { kind: 'split' } | { kind: 'group' }>

const kids = (n: Node): Item[] => (n.kind === 'group' ? n.members : n.children)

/** Every group and split of the tab row, by id. */
function nodes(l: Layout): Map<NodeId, Node> {
  const out = new Map<NodeId, Node>()
  const walk = (t: Top | Item) => {
    if (t.kind !== 'split' && t.kind !== 'group') return
    out.set(t.id, t)
    kids(t).forEach(walk)
  }
  l.main.forEach(walk)
  return out
}

/** The way down from `t` to `terminal`'s pane (or a view's, by its key), as `[node, member key]` steps; null when it
 * is not in `t`. */
function path(t: Top | Item, terminal: number | string): [NodeId, string][] | null {
  if (t.kind !== 'split' && t.kind !== 'group') return (t.kind === 'pane' && terminal === t.terminal) || terminal === keyOf(t) ? [] : null
  for (const c of kids(t)) {
    const rest = path(c, terminal)
    if (rest) return [[t.id, keyOf(c)], ...rest]
  }
  return null
}

/** Where a terminal is drawn: its group or split, or the tab row, a panel or the stack. */
function hosts(l: Layout): Map<number, string> {
  const out = new Map<number, string>()
  const walk = (t: Top | Item, host: string) => {
    if (t.kind === 'pane') out.set(t.terminal, host)
    else if (t.kind === 'split' || t.kind === 'group') kids(t).forEach((c) => walk(c, `node:${t.id}`))
  }
  l.main.forEach((t) => walk(t, 'main'))
  for (const side of ['left', 'right', 'bottom'] as const) for (const d of l[side]) if ('terminal' in d) out.set(d.terminal, side)
  for (const o of l.overlays) if ('terminal' in o) out.set(o.terminal, 'overlay')
  return out
}

/**
 * Which of `now` (keys) the item at `at` of `old` became: itself, else the one holding its terminals (`first` before
 * the others), else the next one of `old` still there, else the previous; null when none is.
 */
function successor(old: (Top | Item)[], at: number, now: (Top | Item)[], first: number | null): string | null {
  const keys = now.map(keyOf)
  const follow = (i: Top | Item, first: number | null): string | null => {
    if (keys.includes(keyOf(i))) return keyOf(i)
    const ts = panes(i)
    const order = first !== null && ts.includes(first) ? [first, ...ts.filter((t) => t !== first)] : ts
    for (const t of order) {
      const holder = now.find((n) => panes(n).includes(t))
      if (holder) return keyOf(holder)
    }
    for (const v of placements(i)) {
      const holder = now.find((n) => placements(n).includes(v))
      if (holder) return keyOf(holder)
    }
    for (const p of pagesOf(i)) {
      const holder = now.find((n) => pagesOf(n).includes(p))
      if (holder) return keyOf(holder)
    }
    for (const f of filesOf(i)) {
      const holder = now.find((n) => filesOf(n).includes(f))
      if (holder) return keyOf(holder)
    }
    return null
  }
  const self = old[at]
  const here = self ? follow(self, first) : null
  if (here !== null) return here
  for (let k = at + 1; k < old.length; k++) {
    const next = follow(old[k]!, null)
    if (next !== null) return next
  }
  for (let k = at - 1; k >= 0; k--) {
    const prev = follow(old[k]!, null)
    if (prev !== null) return prev
  }
  return null
}

export function createView(o: ViewOptions): ClientView {
  let seen = o.layout()
  let selected: string | null = null
  let focused: number | null = null
  let shown: Record<NodeId, string> = {}
  let shownTab: number | null = null
  /** The terminals chosen, the last one first. */
  let chosen: readonly number[] = []
  const listeners = new Set<() => void>()

  const lives = (l: Layout, t: number) => hosts(l).has(t)
  const selectedTop = (l: Layout) => l.main.find((t) => keyOf(t) === selected) ?? null

  /** The pane a tab or member draws first: down through the members it shows; null when that is no terminal. */
  const descend = (t: Top | Item): number | null => {
    if (t.kind === 'pane') return t.terminal
    if (t.kind !== 'split' && t.kind !== 'group') return null
    const ks = kids(t)
    return descend(ks.find((c) => keyOf(c) === shown[t.id]) ?? ks[0]!)
  }

  /** The terminals a tab or member draws: all of a split's, of a group its shown member's. */
  const drawn = (t: Top | Item): number[] => {
    if (t.kind === 'pane') return [t.terminal]
    if (t.kind === 'split') return t.children.flatMap(drawn)
    return t.kind === 'group' ? drawn(t.members.find((c) => keyOf(c) === shown[t.id]) ?? t.members[0]!) : []
  }

  /** Picks the tab, members and pane of `t` in `l`; false when `t` is not in it. */
  const pick = (l: Layout, t: number): boolean => {
    const top = topOf(l, t)
    if (top) {
      selected = keyOf(top)
      shown = { ...shown, ...Object.fromEntries(path(top, t) ?? []) }
    } else if (!lives(l, t)) return false
    focused = t
    return true
  }

  /** Makes the three agree with `l`: a selected tab that exists, and a chosen pane in it (or in a panel or the stack). */
  const settle = (l: Layout) => {
    if (selected === null || !selectedTop(l)) selected = l.main[0] ? keyOf(l.main[0]) : null
    const top = selectedTop(l)
    const steps = top && focused !== null ? path(top, focused) : null
    if (steps) shown = { ...shown, ...Object.fromEntries(steps) }
    else if (focused === null || topOf(l, focused) || !lives(l, focused)) focused = top ? descend(top) : null
    chosen = [...(focused === null ? [] : [focused]), ...chosen.filter((t) => t !== focused && lives(l, t))]
    const all = top ? drawn(top) : []
    shownTab = chosen.find((t) => all.includes(t)) ?? (top ? descend(top) : null) ?? all[0] ?? null
  }

  /** The view after the layout went from `old` to `l`. */
  const follow = (old: Layout, l: Layout) => {
    if (selected !== null) {
      const at = old.main.findIndex((t) => keyOf(t) === selected)
      if (at >= 0) selected = successor(old.main, at, l.main, focused)
    }
    const before = nodes(old)
    const next: Record<NodeId, string> = {}
    for (const [id, n] of nodes(l)) {
      const key = shown[id]
      if (key === undefined) continue
      const now = kids(n)
      const was = before.get(id)
      const at = was ? kids(was).findIndex((c) => keyOf(c) === key) : -1
      const member = now.some((c) => keyOf(c) === key)
        ? key
        : was && at >= 0
          ? successor(kids(was), at, now, focused)
          : null
      if (member !== null) next[id] = member
    }
    shown = next
    settle(l)
  }

  /** Runs `change`, then tells the listeners if anything they see changed. */
  const changing = (change: () => void) => {
    const was = { selected, focused, shown, shownTab }
    change()
    const same =
      was.selected === selected &&
      was.focused === focused &&
      was.shownTab === shownTab &&
      Object.keys(was.shown).length === Object.keys(shown).length &&
      Object.entries(was.shown).every(([k, v]) => shown[k] === v)
    if (same) shown = was.shown
    else for (const cb of [...listeners]) cb()
  }

  /** Catches up with the newest layout, telling which terminals now sit elsewhere. */
  const sync = () => {
    const l = o.layout()
    if (l === seen) return
    // `seen` moves first, so a listener that calls `show` reads the new layout and does not come back here.
    const old = seen
    seen = l
    changing(() => follow(old, l))
    const now = hosts(l)
    for (const [t, host] of hosts(old)) {
      const there = now.get(t)
      if (there !== undefined && there !== host) o.moved(t)
    }
  }

  // The first view: what the address names, else what this device last saw, else the first tab.
  const nodesNow = nodes(seen)
  for (const [id, key] of Object.entries(o.restore?.shown ?? {})) {
    const n = nodesNow.get(id)
    if (n && kids(n).some((c) => keyOf(c) === key)) shown[id] = key
  }
  const first = [o.start, o.restore?.focused ?? null].find((t) => t !== null && lives(seen, t))
  if (first !== undefined && first !== null) pick(seen, first)
  settle(seen)

  o.onLayout(sync)

  /** Shows a pane with no terminal, by its key, in the tab `top` that holds it. */
  const showLone = (top: Top | null, key: string) => {
    sync()
    changing(() => {
      if (!top) return
      selected = keyOf(top)
      shown = { ...shown, ...Object.fromEntries(path(top, key) ?? []) }
      focused = null
      settle(seen)
    })
  }

  return {
    get selected() {
      return selected
    },
    get shown() {
      return shown
    },
    get focused() {
      return focused
    },
    get shownTab() {
      return shownTab
    },
    onChange(cb) {
      const own = () => cb()
      listeners.add(own)
      return () => listeners.delete(own)
    },
    show(terminal) {
      sync()
      changing(() => {
        if (pick(seen, terminal)) settle(seen)
      })
    },
    showView: (placement) => showLone(topOfView(o.layout(), placement), `v${placement}`),
    showPage: (page) => showLone(topOfPage(o.layout(), page), `w${page}`),
    showRoom: (room) => showLone(topOfRoom(o.layout(), room), `r${room}`),
    showFile: (file) => showLone(topOfFile(o.layout(), file), `f${file}`),
  }
}
