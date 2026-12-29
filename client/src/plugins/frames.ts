// Which plugin frames a window keeps, and where each one's host is. A frame never moves in the DOM (moving an iframe
// reloads its page): it is drawn in the frame layer at the window's root, over the place its host keeps for it in the
// layout. A split or a dock moves only that place. Hidden frames stay loaded, the six shown most recently; the seventh
// is let go and loads again when it is shown.

import type { PageFile, TakesNotes } from './pageFile.ts'

/** A plugin view's placement, as the daemon numbers it. */
export type PlacementId = number

/** How many hidden frames stay loaded. */
export const HIDDEN_KEPT = 6

/**
 * The frames to keep: every one shown now, then the hidden ones shown most recently, up to `cap`.
 * `recent`: placements, the one shown last first (a placement seen once is in it).
 */
export function keepMounted(shown: ReadonlySet<PlacementId>, recent: readonly PlacementId[], cap = HIDDEN_KEPT): Set<PlacementId> {
  const keep = new Set(shown)
  let hidden = 0
  for (const p of recent) {
    if (keep.has(p)) continue
    if (hidden === cap) break
    keep.add(p)
    hidden += 1
  }
  return keep
}

/** `recent` after these placements were shown: they go first, in their order, each once. */
export function touch(recent: readonly PlacementId[], shown: Iterable<PlacementId>): PlacementId[] {
  const now = [...new Set(shown)]
  const seen = new Set(now)
  return [...now, ...recent.filter((p) => !seen.has(p))]
}

/** What a frame layer keeps between draws: the placements shown most recently first, and the order its frames were
 * first drawn in (never changed, so no frame moves in the DOM). */
export interface Mounts {
  recent: PlacementId[]
  order: PlacementId[]
}

/** The layer's frames after a change: `shown` are drawn now; only `allowed` placements are drawn at all. */
export function nextMounts(prev: Mounts, shown: ReadonlySet<PlacementId>, allowed: ReadonlySet<PlacementId>): Mounts {
  const visible = [...shown].filter((p) => allowed.has(p))
  const recent = touch(prev.recent, visible).filter((p) => allowed.has(p))
  const keep = keepMounted(new Set(visible), recent)
  const order = prev.order.filter((p) => keep.has(p))
  for (const p of recent) if (keep.has(p) && !order.includes(p)) order.push(p)
  return { recent: recent.filter((p) => keep.has(p)), order }
}

/**
 * The places hosts keep for their frames, by placement: what the frame layer draws over. One per window (a page is
 * one window); a host that goes away takes its place with it, and the frame is hidden until another host shows it.
 */
export class Hosts {
  private readonly places = new Map<PlacementId, HTMLElement>()
  private readonly heights = new Map<PlacementId, number>()
  private readonly files = new Map<number, PageFile>()
  private readonly notes = new Map<PlacementId, TakesNotes>()
  private readonly listeners = new Set<() => void>()
  /** Grows with every change: what a React store reads. */
  version = 0

  /** A host's place for a frame; the returned function takes it away (only if it is still that element). */
  set(placement: PlacementId, el: HTMLElement): () => void {
    this.places.set(placement, el)
    this.changed()
    return () => {
      if (this.places.get(placement) !== el) return
      this.places.delete(placement)
      this.changed()
    }
  }

  get(placement: PlacementId): HTMLElement | null {
    return this.places.get(placement) ?? null
  }

  /** The placements with a place now: the frames this window shows. */
  shown(): Set<PlacementId> {
    return new Set(this.places.keys())
  }

  subscribe(l: () => void): () => void {
    this.listeners.add(l)
    return () => void this.listeners.delete(l)
  }

  /** The content height a page said it has, for a host that sizes to it. */
  setHeight(placement: PlacementId, px: number): void {
    if (this.heights.get(placement) === px) return
    this.heights.set(placement, px)
    this.changed()
  }

  height(placement: PlacementId): number | null {
    return this.heights.get(placement) ?? null
  }

  /** What an open file's pane gives the page that shows it, by the file's id: a later one takes its place. */
  setFile(file: number, given: PageFile): void {
    if (this.files.get(file) === given) return
    this.files.set(file, given)
    this.changed()
  }

  file(file: number): PageFile | null {
    return this.files.get(file) ?? null
  }

  /** Who takes the notes on what a view shows, for a view that has them. */
  setNotes(placement: PlacementId, take: TakesNotes): void {
    if (this.notes.get(placement) === take) return
    this.notes.set(placement, take)
    this.changed()
  }

  notesOf(placement: PlacementId): TakesNotes | null {
    return this.notes.get(placement) ?? null
  }

  private changed(): void {
    this.version += 1
    for (const l of this.listeners) l()
  }
}
