// Moving a pane one place along the split it is in: the menu's "Move left in the split" and its keys.

import { keyOf, leafKey, type Side } from '@agentloft/sdk/layout.ts'
import type { Item, Layout, LayoutItem, Leaf, MoveTo, Split } from '@agentloft/sdk/protocol.gen.ts'
import { itemOfKey } from './shown.ts'
import { isLone, leafOf } from './tabs.ts'

const OTHER: Record<Side, Side> = { left: 'right', right: 'left', up: 'down', down: 'up' }

/** The split that holds the pane of this key as its own child. */
function splitOf(items: readonly Item[], key: string): Split | null {
  for (const i of items) {
    if (i.kind !== 'split') continue
    const found = i.children.some((c) => keyOf(c) === key) ? i : splitOf(i.children, key)
    if (found) return found
  }
  return null
}

/**
 * The move that makes `leaf` trade places with what is next to it on `side`, in the split it is directly in; null at that
 * split's end, across its axis, or outside a split. The split keeps its id, so its name and sizes stay.
 */
export function moveInSplit(l: Pick<Layout, 'main'>, leaf: Leaf, side: Side): { item: LayoutItem; to: MoveTo } | null {
  const key = leafKey(leaf)
  const split = splitOf(l.main.flatMap((t) => (t.kind === 'group' ? t.members : [t])), key)
  if (!split || (split.axis === 'row') !== (side === 'left' || side === 'right')) return null
  const at = split.children.findIndex((c) => keyOf(c) === key)
  const next = split.children[at + (side === 'left' || side === 'up' ? -1 : 1)]
  if (!next) return null
  // A move is told beside a pane, never beside a split: a split next to it goes to the pane's other side instead.
  return isLone(next)
    ? { item: itemOfKey(key), to: { kind: 'beside', pane: leafOf(next), side } }
    : { item: { kind: 'node', node: next.id }, to: { kind: 'beside', pane: leaf, side: OTHER[side] } }
}
