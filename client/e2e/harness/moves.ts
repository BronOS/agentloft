// The test page's own layout changes: what another window's split, move or overlay does to the layout this page is
// sent. The daemon does not make these yet (`layout.move` and `overlay.open` answer `failed`), so the page plays them
// itself, on the same `Layout` the daemon will send; opening and closing terminals stays the daemon's. Pure, and
// nothing here ships.

import type { Opener, Side, Zone } from '@agentloft/sdk/protocol.gen.ts'
import type { TerminalItem as Item, TerminalLayout as Layout, TerminalTop as Top } from '@agentloft/sdk/layout.ts'

let made = 0
/** A node id nobody else uses: ids are never reused. */
const nodeId = () => `harness-${++made}-${Math.random().toString(36).slice(2, 8)}`

const pane = (terminal: number): Item => ({ kind: 'pane', terminal })

/** `i` without `terminal`: a split left with one child becomes that child, an empty one goes. */
function strip<T extends Top | Item>(i: T, terminal: number): Top | Item | null {
  if (i.kind === 'pane') return i.terminal === terminal ? null : i
  const kept = (i.kind === 'split' ? i.children : i.members)
    .map((c) => strip(c, terminal))
    .filter((c): c is Item => c !== null)
  if (kept.length === 0) return null
  if (kept.length === 1) return kept[0]!
  return i.kind === 'split' ? { ...i, children: kept } : { ...i, members: kept }
}

/** `l` without `terminal`, wherever it was. */
export function without(l: Layout, terminal: number): Layout {
  return {
    main: l.main.map((t) => strip(t, terminal) as Top | null).filter((t): t is Top => t !== null),
    left: l.left.filter((d) => d.terminal !== terminal),
    right: l.right.filter((d) => d.terminal !== terminal),
    bottom: l.bottom.filter((d) => d.terminal !== terminal),
    overlays: l.overlays.filter((o) => o.terminal !== terminal),
  }
}

/** `terminal` as a tab of its own, last. */
export function tab(l: Layout, terminal: number): Layout {
  const out = without(l, terminal)
  return { ...out, main: [...out.main, { kind: 'pane', terminal }] }
}

/** `terminal` split beside `anchor`: into the anchor's split when it runs the same way, else a new split. */
export function beside(l: Layout, terminal: number, anchor: number, side: Side): Layout {
  const out = without(l, terminal)
  const axis = side === 'left' || side === 'right' ? 'row' : 'column'
  const after = side === 'right' || side === 'down'
  const put = (i: Item): Item => {
    if (i.kind === 'pane') {
      if (i.terminal !== anchor) return i
      return { kind: 'split', id: nodeId(), axis, children: after ? [i, pane(terminal)] : [pane(terminal), i] }
    }
    const at = i.children.findIndex((c) => c.kind === 'pane' && c.terminal === anchor)
    if (at >= 0 && i.axis === axis) {
      const children = [...i.children]
      children.splice(after ? at + 1 : at, 0, pane(terminal))
      return { ...i, children }
    }
    return { ...i, children: i.children.map(put) }
  }
  const main = out.main.map((t): Top => (t.kind === 'group' ? { ...t, members: t.members.map(put) } : (put(t) as Top)))
  return { ...out, main }
}

/** `terminal` docked in a panel, last. */
export function dock(l: Layout, terminal: number, zone: Zone): Layout {
  const out = without(l, terminal)
  return { ...out, [zone]: [...out[zone], { terminal }] }
}

/** `terminal` as the top overlay. */
export function overlay(l: Layout, terminal: number, opener: Opener): Layout {
  const out = without(l, terminal)
  return { ...out, overlays: [...out.overlays, { terminal, opener }] }
}

/**
 * The page's first layout for `terminals`: the first eight as one tab split in two rows of four, the next two in the
 * right panel, the eleventh as an overlay, the rest as tabs of their own (not shown).
 */
export function arrange(terminals: number[], opener: Opener): Layout {
  const grid = terminals.slice(0, 8)
  const rows: Item[] = []
  for (let i = 0; i < grid.length; i += 4) {
    const row = grid.slice(i, i + 4).map(pane)
    rows.push(row.length === 1 ? row[0]! : { kind: 'split', id: nodeId(), axis: 'row', children: row })
  }
  const main: Top[] = []
  if (rows.length === 1) main.push(rows[0] as Top)
  else if (rows.length > 1) main.push({ kind: 'split', id: nodeId(), axis: 'column', children: rows })
  for (const t of terminals.slice(11)) main.push({ kind: 'pane', terminal: t })
  return {
    main,
    left: [],
    right: terminals.slice(8, 10).map((terminal) => ({ terminal })),
    bottom: [],
    overlays: terminals.slice(10, 11).map((terminal) => ({ terminal, opener })),
  }
}

/** Every terminal `l` places, in no particular order. */
export function placed(l: Layout): Set<number> {
  const out = new Set<number>()
  const walk = (i: Top | Item) => {
    if (i.kind === 'pane') out.add(i.terminal)
    else (i.kind === 'split' ? i.children : i.members).forEach(walk)
  }
  l.main.forEach(walk)
  for (const d of [...l.left, ...l.right, ...l.bottom, ...l.overlays]) out.add(d.terminal)
  return out
}
