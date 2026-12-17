// Reordering the tab row by dragging: where a drop lands, and the order the row shows until the daemon's layout holds
// the move. A drag only reorders whole tabs; nothing is dropped into a split or a group. The row never jumps back: a
// drop shows its order at once and keeps it until a layout with the move's `rev` (or a later one) arrives, or the move
// is refused.

/** Where a pointer at `x` drops among tabs whose middles are `mids` (in order): the index it goes before. */
export function dropSpot(mids: readonly number[], x: number): number {
  const at = mids.findIndex((m) => x < m)
  return at < 0 ? mids.length : at
}

/**
 * The move a drop at `spot` asks for: `before`, the key of the tab it goes in front of (null: last). Null when the drop
 * leaves the order as it is.
 */
export function dropMove(order: readonly string[], key: string, spot: number): { before: string | null } | null {
  const from = order.indexOf(key)
  if (from < 0 || spot === from || spot === from + 1) return null
  return { before: order[spot] ?? null }
}

/** `order` with `key` put in front of `before` (or last). */
export function reordered(order: readonly string[], key: string, before: string | null): string[] {
  const rest = order.filter((k) => k !== key)
  const at = before === null ? rest.length : rest.indexOf(before)
  return at < 0 ? [...rest, key] : [...rest.slice(0, at), key, ...rest.slice(at)]
}

/**
 * The order the row shows while a drop is on its way: the dropped order until the layout's `rev` reaches the move's,
 * then the layout's own. Each window keeps one.
 */
export interface Pending {
  /** The keys in the row's order now. */
  order(layout: readonly string[], rev: number): readonly string[]
  /** A drop: `key` in front of `before`. Answers the function that settles it with the move's rev (null: refused). */
  drop(layout: readonly string[], key: string, before: string | null): (rev: number | null) => void
  onChange(cb: () => void): () => void
}

export function createPending(): Pending {
  /** The order shown, and the rev that holds it once the answer is in (undefined: not yet answered). */
  let held: { order: string[]; rev: number | undefined; id: number } | null = null
  let ids = 0
  const listeners = new Set<() => void>()
  const tell = () => {
    for (const l of listeners) l()
  }
  return {
    order(layout, rev) {
      if (!held) return layout
      if (held.rev !== undefined && rev >= held.rev) {
        held = null
        return layout
      }
      // A tab that came or went meanwhile shows as the layout has it: the held order covers the keys it knew.
      const known = held.order.filter((k) => layout.includes(k))
      return [...known, ...layout.filter((k) => !known.includes(k))]
    },
    drop(layout, key, before) {
      const id = ++ids
      held = { order: reordered(layout, key, before), rev: undefined, id }
      tell()
      return (rev) => {
        if (held?.id !== id) return
        if (rev === null) held = null
        else held = { ...held, rev }
        tell()
      }
    },
    onChange(cb) {
      listeners.add(cb)
      return () => void listeners.delete(cb)
    },
  }
}
