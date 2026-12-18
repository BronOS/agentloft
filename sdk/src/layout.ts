// Reading a project's layout: which tab holds a terminal, a tab's key, its panes in order, and the pane beside
// another one. Pure: the daemon owns the layout and sends it whole; this only reads it.
//
// A tab's key is what a view remembers it by: a node's id, or `t<terminal>` for a lone pane, which has no node. Node
// ids are never reused, so an old key either names the same tab or nothing.

import type { Group, Item, Layout, Opener, Split, TerminalId, Top } from './protocol.gen.ts'

export type Side = 'left' | 'right' | 'up' | 'down'

// ── A layout of terminals only ──────────────────────────────────────────────────────────────────────────────────────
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
  if (i.kind === 'view') return null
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

/** The tab of the tab row that holds `terminal`; null when it is in a panel, the stack or nowhere. */
export function topOf(l: TerminalLayout, terminal: number): TerminalTop | null {
  return l.main.find((t) => panes(t).includes(terminal)) ?? null
}

/** The terminals of a tab, a split, a panel's pane or an overlay, in order (depth first). */
export function panes(i: TerminalTop | TerminalDocked | TerminalOverlay): number[] {
  if (!('kind' in i)) return [i.terminal]
  if (i.kind === 'pane') return [i.terminal]
  return (i.kind === 'split' ? i.children : i.members).flatMap(panes)
}

/** `t12` for a lone pane, else the node's id. */
export function keyOf(t: TerminalTop): string {
  return t.kind === 'pane' ? `t${t.terminal}` : t.id
}

/** Every terminal of the tab row, in order. */
export function members(l: TerminalLayout): number[] {
  return l.main.flatMap(panes)
}

type Rect = { x0: number; y0: number; x1: number; y1: number }

/** Where each pane of `i` sits in a unit square, its splits cut evenly (sizes are each window's own, not known here). */
function rects(i: TerminalItem, r: Rect, out: Map<number, Rect>): void {
  if (i.kind === 'pane') {
    out.set(i.terminal, r)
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
export function neighbour(i: TerminalItem, from: number, side: Side): number | null {
  const all = new Map<number, Rect>()
  rects(i, { x0: 0, y0: 0, x1: 1, y1: 1 }, all)
  const f = all.get(from)
  if (!f) return null
  const across = side === 'left' || side === 'right'
  let best: number | null = null
  let most = EPS
  for (const [t, r] of all) {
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
