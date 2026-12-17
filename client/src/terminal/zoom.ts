// Text size for this window: one step over the `termSize` setting, the same for every terminal in the window. Kept
// per device and project, so a reload comes back at it; another window open now keeps its own until it reloads.

/** The text sizes the terminals take, in px, as the setting's own range. */
export const MIN_SIZE = 8
export const MAX_SIZE = 32

type Storage = Pick<globalThis.Storage, 'getItem' | 'setItem' | 'removeItem'>

export interface Zoom {
  /** The text size for `project` over the setting's `base`. */
  size(project: string, base: number): number
  bigger(project: string): void
  smaller(project: string): void
  normal(project: string): void
  onChange(cb: () => void): () => void
}

const key = (project: string) => `agentloft.zoom.${project}`
const clamp = (n: number) => Math.min(MAX_SIZE, Math.max(MIN_SIZE, n))

export function createZoom(storage: Storage | null): Zoom {
  const steps = new Map<string, number>()
  const listeners = new Set<() => void>()
  /** The base the last step was taken over: a step past the ends is not kept, so the next press shows at once. */
  const bases = new Map<string, number>()
  const step = (project: string) => {
    let s = steps.get(project)
    if (s === undefined) {
      const stored = Number(read(project))
      s = Number.isInteger(stored) ? stored : 0
      steps.set(project, s)
    }
    return s
  }
  const read = (project: string) => {
    try {
      return storage?.getItem(key(project)) ?? null
    } catch {
      return null
    }
  }
  const write = (project: string, s: number) => {
    steps.set(project, s)
    try {
      if (s === 0) storage?.removeItem(key(project))
      else storage?.setItem(key(project), String(s))
    } catch {
      // Storage refused (full, or private browsing): the step holds for this page only.
    }
    for (const l of listeners) l()
  }
  const by = (project: string, d: number) => {
    const base = bases.get(project) ?? 13
    const now = clamp(base + step(project))
    write(project, clamp(now + d) - base)
  }
  return {
    size(project, base) {
      bases.set(project, base)
      return clamp(base + step(project))
    },
    bigger: (p) => by(p, 1),
    smaller: (p) => by(p, -1),
    normal: (p) => write(p, 0),
    onChange(cb) {
      listeners.add(cb)
      return () => void listeners.delete(cb)
    },
  }
}

/** This window's zoom, kept in the device's storage. */
export const zoom = createZoom(typeof localStorage === 'undefined' ? null : localStorage)
