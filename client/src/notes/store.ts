// The person's notes, until they are sent (ADR 0061): in this browser's own storage, by their subject's key, so every
// window has the same ones and they outlive a closed overlay and a reload. The daemon keeps none.

import type { Place, Subject } from './subject.ts'

export interface Note<P extends Place = Place> {
  /** Nobody else's, in any window: a page knows the note by it. */
  id: number
  text: string
  /** Where it is, or, once `gone`, where it was. */
  on: P
  gone: boolean
}

export interface Notes<P extends Place = Place> {
  /** In the order of their text. */
  readonly notes: readonly Note<P>[]
  /** What the person says of the whole. */
  readonly whole: string
}

export const NONE: Notes<never> = { notes: [], whole: '' }
export const PREFIX = 'agentloft.notes.'

export const count = (n: Notes): number => n.notes.length + (n.whole.trim() ? 1 : 0)

export function newId(): number {
  return crypto.getRandomValues(new Uint32Array(1))[0]! % 0x7fff_fffe + 1
}

/** What is stored, as far as it reads: another version of agentloft may have written it. */
function read<P extends Place>(on: Subject<P>, text: string | null): Notes<P> {
  if (text === null) return NONE
  try {
    const x = JSON.parse(text) as { notes?: unknown; whole?: unknown } | null
    const notes = (Array.isArray(x?.notes) ? (x.notes as Partial<Note>[]) : []).filter((n): n is Note<P> => Number.isInteger(n?.id) && typeof n.text === 'string' && typeof n.gone === 'boolean' && on.isPlace(n.on))
    return { notes, whole: typeof x?.whole === 'string' ? x.whole : '' }
  } catch {
    return NONE
  }
}

export class NotesStore {
  readonly #storage: Storage | null
  /** What this window has read or written: also what the storage did not take. By key, so each has its own places. */
  readonly #all = new Map<string, Notes>()
  /** What the storage did not take: only this window has it. */
  readonly #own = new Set<string>()
  readonly #listeners = new Set<() => void>()

  constructor(storage: Storage | null) {
    this.#storage = storage
  }

  /** Another window wrote some notes. */
  heard(key: string | null): void {
    if (key !== null && !key.startsWith(PREFIX)) return
    if (key === null) {
      this.#all.clear()
      this.#own.clear()
    } else {
      this.#all.delete(key.slice(PREFIX.length))
      this.#own.delete(key.slice(PREFIX.length))
    }
    this.#changed()
  }

  subscribe = (l: () => void): (() => void) => {
    this.#listeners.add(l)
    return () => void this.#listeners.delete(l)
  }

  get<P extends Place>(on: Subject<P>): Notes<P> {
    let n = this.#all.get(on.key) as Notes<P> | undefined
    if (!n) {
      n = this.#load(on)
      this.#all.set(on.key, n)
    }
    return n
  }

  /** Its notes as every window left them: another one's last word may not have been heard here yet. */
  now<P extends Place>(on: Subject<P>): Notes<P> {
    if (this.#storage && !this.#own.has(on.key)) this.#all.delete(on.key)
    return this.get(on)
  }

  /** Changes what is there now, not what this window saw last. */
  change<P extends Place>(on: Subject<P>, how: (now: Notes<P>) => Notes<P>): void {
    const now = this.now(on)
    const next = how(now)
    if (next !== now) this.set(on, next)
  }

  set<P extends Place>(on: Subject<P>, next: Notes<P>): void {
    const { key } = on
    const kept = { notes: next.notes.toSorted((a, b) => on.order(a.on, b.on) || a.id - b.id), whole: next.whole }
    this.#all.set(key, kept)
    try {
      if (count(kept) === 0) this.#storage?.removeItem(PREFIX + key)
      else this.#storage?.setItem(PREFIX + key, JSON.stringify(kept))
      this.#own.delete(key)
    } catch {
      this.#own.add(key)
      // Full, or none: they live as long as this window.
    }
    this.#changed()
  }

  /** Puts notes back that were taken to be sent, with those written since. */
  back<P extends Place>(on: Subject<P>, was: Notes<P>): void {
    this.change(on, (now) => {
      const have = new Set(now.notes.map((n) => n.id))
      return {
        notes: [...now.notes, ...was.notes.filter((n) => !have.has(n.id))],
        whole: [was.whole, now.whole].filter((x) => x.trim()).join('\n\n'),
      }
    })
  }

  #load<P extends Place>(on: Subject<P>): Notes<P> {
    try {
      return read(on, this.#storage?.getItem(PREFIX + on.key) ?? null)
    } catch {
      return NONE
    }
  }

  #changed(): void {
    for (const l of this.#listeners) l()
  }
}

function browsers(): Storage | null {
  try {
    return globalThis.localStorage ?? null
  } catch {
    return null
  }
}

export const notesStore = new NotesStore(browsers())
if (typeof addEventListener === 'function') addEventListener('storage', (e) => notesStore.heard(e.key))
