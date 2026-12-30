// What this browser remembers of a project's window: the sizes of its panels and splits, what its view and each panel
// last showed, and the misplaced terminals it already told the person about. Kept per device (the browser's storage) and per
// project; nothing of it is sent. Each window reads it once at its start and then keeps its own copy, so two open
// windows never follow each other; what the next start reads is the last one written.

import type { NodeId, ProjectId } from '@agentloft/sdk/protocol.gen.ts'

/** The browser's `localStorage`, or a fake with its shape. */
export interface KeyStore {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

/** What a view needs to come back as it was: each group's or split's shown member, and the pane chosen. */
export type Restore = { shown: Record<NodeId, string>; focused: number | null }

/** `pinned`: the panels that stay beside the centre whatever the room. `on`: what each panel shows, or comes back with, the one shown longest first. `shares`: the part of its panel each
 * thing takes beside others. Both by the things' keys (shown.ts). `known`: the plugins' views in the panels that were on show
 * or came before this browser looked; one that is not named is marked as new. Absent until this browser kept it. `trail`: the
 * tabs the person was on, the latest first (trail.ts). */
type Saved = { trail?: string[]; known?: string[]; sizes: Record<string, number>; restore?: Restore; told: number[]; hidden: string[]; pinned: string[]; on: Record<string, string[]>; shares: Record<string, number> }

/** This browser's storage; null where there is none (or it may not be used): then nothing outlives the page. */
export function browserStore(): KeyStore | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage
  } catch {
    return null
  }
}

const keyFor = (project: ProjectId) => `agentloft.window.${project}`

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/** The project's saved state; anything unreadable reads as nothing saved. */
function read(store: KeyStore | null, project: ProjectId): Saved {
  let raw: unknown = null
  try {
    raw = JSON.parse(store?.getItem(keyFor(project)) ?? 'null')
  } catch {
    raw = null
  }
  const out: Saved = { sizes: {}, told: [], hidden: [], pinned: [], on: {}, shares: {} }
  if (!isRecord(raw)) return out
  if (isRecord(raw.sizes))
    for (const [k, v] of Object.entries(raw.sizes)) if (typeof v === 'number' && v >= 0 && v <= 1) out.sizes[k] = v
  if (Array.isArray(raw.told)) out.told = raw.told.filter((t): t is number => Number.isInteger(t))
  if (Array.isArray(raw.hidden)) out.hidden = raw.hidden.filter((h): h is string => typeof h === 'string')
  if (Array.isArray(raw.pinned)) out.pinned = raw.pinned.filter((h): h is string => typeof h === 'string')
  if (Array.isArray(raw.trail)) out.trail = raw.trail.filter((k): k is string => typeof k === 'string')
  if (Array.isArray(raw.known)) out.known = raw.known.filter((k): k is string => typeof k === 'string')
  if (isRecord(raw.on)) for (const [side, keys] of Object.entries(raw.on)) if (Array.isArray(keys)) out.on[side] = keys.filter((k): k is string => typeof k === 'string')
  if (isRecord(raw.shares)) for (const [k, v] of Object.entries(raw.shares)) if (typeof v === 'number' && v > 0 && v <= 1) out.shares[k] = v
  const r = raw.restore
  if (isRecord(r) && isRecord(r.shown) && (r.focused === null || Number.isInteger(r.focused))) {
    const shown: Record<NodeId, string> = {}
    for (const [k, v] of Object.entries(r.shown)) if (typeof v === 'string') shown[k] = v
    out.restore = { shown, focused: r.focused as number | null }
  }
  return out
}

/** Changes the stored state as it is now (another window may have written since this one read it). */
function write(store: KeyStore | null, project: ProjectId, change: (s: Saved) => Saved): void {
  try {
    store?.setItem(keyFor(project), JSON.stringify(change(read(store, project))))
  } catch {
    // Full or refused: the sizes stay this page's own.
  }
}

/** A window's sizes in a project, each a fraction from 0 to 1, by name ("bottom", "right", a split's id). */
export interface Sizes {
  get(name: string, fallback: number): number
  set(name: string, at: number): void
  /** Forgets it: the default again. */
  clear(name: string): void
}

export function sizesFor(project: ProjectId, store: KeyStore | null = browserStore()): Sizes {
  const mine = read(store, project).sizes
  return {
    get: (name, fallback) => mine[name] ?? fallback,
    set(name, at) {
      mine[name] = at
      write(store, project, (s) => ({ ...s, sizes: { ...s.sizes, [name]: at } }))
    },
    clear(name) {
      delete mine[name]
      write(store, project, (s) => {
        const { [name]: _, ...sizes } = s.sizes
        return { ...s, sizes }
      })
    },
  }
}

/** What this device's view of the project last showed; undefined when nothing is saved. */
export function loadRestore(project: ProjectId, store: KeyStore | null = browserStore()): Restore | undefined {
  return read(store, project).restore
}

export function saveRestore(project: ProjectId, r: Restore, store: KeyStore | null = browserStore()): void {
  write(store, project, (s) => ({ ...s, restore: { shown: { ...r.shown }, focused: r.focused } }))
}

/** The tabs the person was on in this project, the latest first (trail.ts). */
export function loadTrail(project: ProjectId, store: KeyStore | null = browserStore()): readonly string[] {
  return read(store, project).trail ?? []
}

export function saveTrail(project: ProjectId, trail: readonly string[], store: KeyStore | null = browserStore()): void {
  write(store, project, (s) => ({ ...s, trail: [...trail] }))
}

/** What the panels showed: `hidden`, the ones ("bottom", "right") this device's person hid (one that holds something shows
 * unless it is named here), what each shows, the parts beside each other, the pinned ones, and the plugins' views it knows. */
export type SavedPanels = Pick<Saved, 'hidden' | 'pinned' | 'on' | 'shares' | 'known'>

export function loadPanels(project: ProjectId, store: KeyStore | null = browserStore()): SavedPanels {
  const { hidden, pinned, on, shares, known } = read(store, project)
  return { hidden, pinned, on, shares, ...(known === undefined ? {} : { known }) }
}

export function savePanels(project: ProjectId, p: Partial<SavedPanels>, store: KeyStore | null = browserStore()): void {
  write(store, project, (s) => ({ ...s, ...p }))
}

/**
 * Of the terminals the daemon put in the bottom panel because they had no place, those this browser has not told the
 * person about yet; they count as told from now on. The daemon names them for one run only and never reuses an id, so
 * only those it still names are kept.
 */
export function untold(project: ProjectId, repaired: readonly number[], store: KeyStore | null = browserStore()): number[] {
  const told = new Set(read(store, project).told)
  const fresh = repaired.filter((t) => !told.has(t))
  const stale = [...told].some((t) => !repaired.includes(t))
  if (fresh.length > 0 || stale) write(store, project, (s) => ({ ...s, told: [...repaired] }))
  return fresh
}
