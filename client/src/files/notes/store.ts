// The person's notes on files, until they are sent (ADR 0061): in this browser's own storage, by project and path, so
// every window has the same ones and they outlive a closed overlay and a reload. The daemon keeps none.

import type { Passage } from '../../plugins/pageFile.ts'

export interface Note {
  /** Nobody else's, in any window: a page knows the note by it. */
  id: number
  text: string
  /** Where it is, or, once `gone`, where it was. */
  on: Passage
  gone: boolean
}

export interface FileNotes {
  /** In the order of their text. */
  readonly notes: readonly Note[]
  /** What the person says of the whole file. */
  readonly whole: string
}

export interface Where {
  project: string
  path: string
}

export const NONE: FileNotes = { notes: [], whole: '' }
const PREFIX = 'agentloft.notes.'

export const count = (n: FileNotes): number => n.notes.length + (n.whole.trim() ? 1 : 0)

/** Whether `a` comes after `b` in the text. */
const after = (a: Note, b: Note) => a.on.line - b.on.line || a.on.column - b.on.column || a.id - b.id

export function newId(): number {
  return crypto.getRandomValues(new Uint32Array(1))[0]! % 0x7fff_fffe + 1
}

const isPassage = (x: unknown): x is Passage => {
  const p = x as Partial<Passage> | null
  return typeof p === 'object' && p !== null && typeof p.quote === 'string' && [p.line, p.column, p.endLine, p.endColumn].every(Number.isInteger)
}

/** What is stored, as far as it reads: another version of agentloft may have written it. */
function read(text: string | null): FileNotes {
  if (text === null) return NONE
  try {
    const x = JSON.parse(text) as { notes?: unknown; whole?: unknown } | null
    const notes = (Array.isArray(x?.notes) ? (x.notes as Partial<Note>[]) : []).filter((n): n is Note => Number.isInteger(n?.id) && typeof n.text === 'string' && typeof n.gone === 'boolean' && isPassage(n.on))
    return { notes, whole: typeof x?.whole === 'string' ? x.whole : '' }
  } catch {
    return NONE
  }
}

export class NotesStore {
  readonly #storage: Storage | null
  /** What this window has read or written: also what the storage did not take. */
  readonly #all = new Map<string, FileNotes>()
  /** What the storage did not take: only this window has it. */
  readonly #own = new Set<string>()
  readonly #listeners = new Set<() => void>()

  constructor(storage: Storage | null) {
    this.#storage = storage
  }

  /** Another window wrote a file's notes. */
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

  get(at: Where): FileNotes {
    const key = keyOf(at)
    let n = this.#all.get(key)
    if (!n) {
      n = this.#load(key)
      this.#all.set(key, n)
    }
    return n
  }

  /** The file's notes as every window left them: another one's last word may not have been heard here yet. */
  now(at: Where): FileNotes {
    const key = keyOf(at)
    if (this.#storage && !this.#own.has(key)) this.#all.delete(key)
    return this.get(at)
  }

  /** Changes what is there now, not what this window saw last. */
  change(at: Where, how: (now: FileNotes) => FileNotes): void {
    const now = this.now(at)
    const next = how(now)
    if (next !== now) this.set(at, next)
  }

  set(at: Where, next: FileNotes): void {
    const key = keyOf(at)
    const kept = { notes: next.notes.toSorted(after), whole: next.whole }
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
  back(at: Where, was: FileNotes): void {
    this.change(at, (now) => {
      const have = new Set(now.notes.map((n) => n.id))
      return {
        notes: [...now.notes, ...was.notes.filter((n) => !have.has(n.id))],
        whole: [was.whole, now.whole].filter((x) => x.trim()).join('\n\n'),
      }
    })
  }

  /** Files have other names now: their notes go along. All are taken out first, for two may have changed names. */
  follow(project: string, moves: readonly { was: string; path: string }[]): void {
    const taken = moves.map((m) => ({ to: { project, path: m.path }, from: { project, path: m.was }, notes: this.now({ project, path: m.was }) })).filter((t) => count(t.notes) > 0)
    for (const t of taken) this.set(t.from, NONE)
    for (const t of taken) this.back(t.to, t.notes)
  }

  #load(key: string): FileNotes {
    try {
      return read(this.#storage?.getItem(PREFIX + key) ?? null)
    } catch {
      return NONE
    }
  }

  #changed(): void {
    for (const l of this.#listeners) l()
  }
}

const keyOf = (at: Where): string => `${at.project}:${at.path}`

function browsers(): Storage | null {
  try {
    return globalThis.localStorage ?? null
  } catch {
    return null
  }
}

export const notesStore = new NotesStore(browsers())
if (typeof addEventListener === 'function') addEventListener('storage', (e) => notesStore.heard(e.key))
