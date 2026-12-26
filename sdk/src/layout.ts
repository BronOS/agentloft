// Reading a project's layout: which tab holds a terminal, a tab's key, its panes in order, and the pane beside
// another one. Pure: the daemon owns the layout and sends it whole; this only reads it.
//
// A tab's key is what a view remembers it by: a node's id, or `t<terminal>` for a lone pane, which has no node. Node
// ids are never reused, so an old key either names the same tab or nothing.

import type { Docked, FileId, Group, Item, Layout, Leaf, Opener, Overlay, PageId, PlacementId, RoomId, Split, TerminalId, Top } from './protocol.gen.ts'

export type Side = 'left' | 'right' | 'up' | 'down'

// ── A layout of terminals only (for readers that draw no views) ──────────────────────────────────────────────────────────────────────────────────────
//
// A layout's leaves are terminals' panes and plugin views' placements. This client draws terminals only, so it reads
// every layout through `terminalsOnly`: a view is skipped wherever it sits, never drawn as a terminal. The types below
// are the protocol's with the view variants taken out; drawing views means reading the protocol's own types instead.

export type TerminalSplit = Omit<Split, 'children'> & { children: TerminalItem[] }
export type TerminalGroup = Omit<Group, 'members'> & { members: TerminalItem[] }
export type TerminalItem = { kind: 'pane'; terminal: TerminalId } | ({ kind: 'split' } & TerminalSplit)
export type TerminalTop = TerminalItem | ({ kind: 'group' } & TerminalGroup)
export type TerminalDocked = { terminal: TerminalId; entry?: string }
export type TerminalOverlay = TerminalDocked & { size?: number; opener: Opener }
export type TerminalLayout = {
  main: TerminalTop[]
  left: TerminalDocked[]
  right: TerminalDocked[]
  bottom: TerminalDocked[]
  overlays: TerminalOverlay[]
}

const item = (i: Item): TerminalItem | null => {
  if (i.kind === 'pane') return { kind: 'pane', terminal: i.terminal }
  if (i.kind === 'view' || i.kind === 'page' || i.kind === 'room' || i.kind === 'file') return null
  const children = i.children.map(item).filter((c) => c !== null)
  return normalSplit({ ...i, children })
}

/** A split left with one child is that child, with none goes; a split in a split of its axis joins it (as the
 * daemon does). */
const normalSplit = (s: { kind: 'split' } & TerminalSplit): TerminalItem | null => {
  const children = s.children.flatMap((c) => (c.kind === 'split' && c.axis === s.axis ? c.children : [c]))
  if (children.length === 0) return null
  if (children.length === 1) return children[0]!
  return { ...s, children }
}

const top = (t: Top): TerminalTop | null => {
  if (t.kind !== 'group') return item(t)
  const members = t.members.map(item).filter((m) => m !== null)
  if (members.length === 0) return null
  if (members.length === 1) return members[0]!
  return { ...t, members }
}

/** `l` without its plugin views, normalized as the daemon normalizes: what this client draws. */
export function terminalsOnly(l: Layout): TerminalLayout {
  const docked = (ds: Layout['left']): TerminalDocked[] =>
    ds.flatMap((d) =>
      'terminal' in d ? [{ terminal: d.terminal, ...(d.entry !== undefined && { entry: d.entry }) }] : [],
    )
  return {
    main: l.main.map(top).filter((t) => t !== null),
    left: docked(l.left),
    right: docked(l.right),
    bottom: docked(l.bottom),
    overlays: l.overlays.flatMap((o) =>
      'terminal' in o
        ? [
            {
              terminal: o.terminal,
              ...(o.entry !== undefined && { entry: o.entry }),
              ...(o.size !== undefined && { size: o.size }),
              opener: o.opener,
            },
          ]
        : [],
    ),
  }
}

// ── Reading a layout ──
//
// These read the protocol's layout, views and all, and a layout of terminals only alike. A leaf is a terminal's pane
// or a plugin view's placement: `panes` lists the terminals, `placements` the views.

/** The tab of the tab row that holds `terminal`; null when it is in a panel, the stack or nowhere. */
export function topOf<T extends Top>(l: { readonly main: readonly T[] }, terminal: number): T | null {
  return l.main.find((t) => panes(t).includes(terminal)) ?? null
}

/** The tab of the tab row that holds the view `placement`; null when it is elsewhere or nowhere. */
export function topOfView<T extends Top>(l: { readonly main: readonly T[] }, placement: PlacementId): T | null {
  return l.main.find((t) => placements(t).includes(placement)) ?? null
}

/** The tab of the tab row that holds the Browser's page `page`; null when it is elsewhere or nowhere. */
export function topOfPage<T extends Top>(l: { readonly main: readonly T[] }, page: PageId): T | null {
  return l.main.find((t) => pagesOf(t).includes(page)) ?? null
}

/** The tab of the tab row that holds the room `room`; null when it is elsewhere or nowhere. */
export function topOfRoom<T extends Top>(l: { readonly main: readonly T[] }, room: RoomId): T | null {
  return l.main.find((t) => roomsOf(t).includes(room)) ?? null
}

/** The tab of the tab row that holds the open file `file`; null when it is elsewhere or nowhere. */
export function topOfFile<T extends Top>(l: { readonly main: readonly T[] }, file: FileId): T | null {
  return l.main.find((t) => filesOf(t).includes(file)) ?? null
}

/** The terminals of a tab, a split, a panel's pane or an overlay, in order (depth first); a view has none. */
export function panes(i: Top | Item | Docked | Overlay): number[] {
  if (!('kind' in i)) return 'terminal' in i ? [i.terminal] : []
  if (i.kind === 'pane') return [i.terminal]
  if (i.kind === 'view' || i.kind === 'page' || i.kind === 'room' || i.kind === 'file') return []
  return (i.kind === 'split' ? i.children : i.members).flatMap(panes)
}

/** The plugin views of a tab, a split, a panel's pane or an overlay, in order (depth first). */
export function placements(i: Top | Item | Docked | Overlay): PlacementId[] {
  if (!('kind' in i)) return 'placement' in i ? [i.placement] : []
  if (i.kind === 'view') return [i.placement]
  if (i.kind === 'pane' || i.kind === 'page' || i.kind === 'room' || i.kind === 'file') return []
  return (i.kind === 'split' ? i.children : i.members).flatMap(placements)
}

/** The Browser's pages of a tab, a split, a panel's pane or an overlay, in order (depth first). */
export function pagesOf(i: Top | Item | Docked | Overlay): PageId[] {
  if (!('kind' in i)) return 'page' in i ? [i.page] : []
  if (i.kind === 'page') return [i.page]
  if (i.kind === 'pane' || i.kind === 'view' || i.kind === 'room' || i.kind === 'file') return []
  return (i.kind === 'split' ? i.children : i.members).flatMap(pagesOf)
}

/** The rooms of a tab, a split, a panel's pane or an overlay, in order (depth first). */
export function roomsOf(i: Top | Item | Docked | Overlay): RoomId[] {
  if (!('kind' in i)) return 'room' in i ? [i.room] : []
  if (i.kind === 'room') return [i.room]
  if (i.kind === 'pane' || i.kind === 'view' || i.kind === 'page' || i.kind === 'file') return []
  return (i.kind === 'split' ? i.children : i.members).flatMap(roomsOf)
}

/** The open files of a tab, a split, a panel's pane or an overlay, in order (depth first). */
export function filesOf(i: Top | Item | Docked | Overlay): FileId[] {
  if (!('kind' in i)) return 'file' in i ? [i.file] : []
  if (i.kind === 'file') return [i.file]
  if (i.kind === 'pane' || i.kind === 'view' || i.kind === 'page' || i.kind === 'room') return []
  return (i.kind === 'split' ? i.children : i.members).flatMap(filesOf)
}

/** A leaf's key, as `keyOf` gives its pane's: `t12`, `v3`, `w4`, `r5`, `f6`. */
export function leafKey(l: Leaf): string {
  if (typeof l === 'number') return `t${l}`
  return 'view' in l ? `v${l.view}` : 'page' in l ? `w${l.page}` : 'room' in l ? `r${l.room}` : `f${l.file}`
}

/** `t12` for a lone pane, `v3` for a lone view, `w4` for a lone page, `r5` for a lone room, `f6` for a lone file,
 * else the node's id. */
export function keyOf(t: Top | Item): string {
  switch (t.kind) {
    case 'pane':
      return `t${t.terminal}`
    case 'view':
      return `v${t.placement}`
    case 'page':
      return `w${t.page}`
    case 'room':
      return `r${t.room}`
    case 'file':
      return `f${t.file}`
    default:
      return t.id
  }
}

/** Every terminal of the tab row, in order. */
export function members(l: { readonly main: readonly Top[] }): number[] {
  return l.main.flatMap(panes)
}

/** Every view of a layout, wherever it is: the tab row, a panel, the stack or a slot. */
export function allPlacements(l: Layout): PlacementId[] {
  return [
    ...l.main.flatMap(placements),
    ...[...l.left, ...l.right, ...l.bottom].flatMap(placements),
    ...l.overlays.flatMap(placements),
    ...l.slots,
  ]
}

type Rect = { x0: number; y0: number; x1: number; y1: number }

/** The leaf a pane of a split or a group is. */
const leafOf = (i: Exclude<Item, { kind: 'split' }>): Leaf =>
  i.kind === 'pane'
    ? i.terminal
    : i.kind === 'view'
      ? { view: i.placement }
      : i.kind === 'page'
        ? { page: i.page }
        : i.kind === 'room'
          ? { room: i.room }
          : { file: i.file }

/** Where each pane of `i` sits in a unit square, its splits cut evenly (sizes are each window's own, not known here). */
function rects(i: Item, r: Rect, out: Map<string, { leaf: Leaf; r: Rect }>): void {
  // A view, a page, a room or a file is a pane like a terminal's: it takes its share of the space, and the keys move into it and out of it.
  if (i.kind !== 'split') {
    out.set(keyOf(i), { leaf: leafOf(i), r })
    return
  }
  const n = i.children.length
  i.children.forEach((c, k) => {
    const cut =
      i.axis === 'row'
        ? { x0: r.x0 + ((r.x1 - r.x0) * k) / n, x1: r.x0 + ((r.x1 - r.x0) * (k + 1)) / n, y0: r.y0, y1: r.y1 }
        : { y0: r.y0 + ((r.y1 - r.y0) * k) / n, y1: r.y0 + ((r.y1 - r.y0) * (k + 1)) / n, x0: r.x0, x1: r.x1 }
    rects(c, cut, out)
  })
}

const EPS = 1e-9

/**
 * The pane of `i` across the edge of `from` on `side`: of those touching that edge, the one sharing the most of it,
 * and on a tie the first (topmost or leftmost). Null at the outer edge, or when `from` is not in `i`.
 */
export function neighbour(i: Item, from: Leaf, side: Side): Leaf | null {
  const all = new Map<string, { leaf: Leaf; r: Rect }>()
  rects(i, { x0: 0, y0: 0, x1: 1, y1: 1 }, all)
  const f = all.get(leafKey(from))?.r
  if (!f) return null
  const across = side === 'left' || side === 'right'
  let best: Leaf | null = null
  let most = EPS
  for (const { leaf: t, r } of all.values()) {
    const touches =
      side === 'left'
        ? Math.abs(r.x1 - f.x0) < EPS
        : side === 'right'
          ? Math.abs(r.x0 - f.x1) < EPS
          : side === 'up'
            ? Math.abs(r.y1 - f.y0) < EPS
            : Math.abs(r.y0 - f.y1) < EPS
    if (!touches) continue
    const shared = across
      ? Math.min(r.y1, f.y1) - Math.max(r.y0, f.y0)
      : Math.min(r.x1, f.x1) - Math.max(r.x0, f.x0)
    // Panes come in order, top and left first, so a strictly larger share is needed to replace the first.
    if (shared > most + EPS) {
      best = t
      most = shared
    }
  }
  return best
}
