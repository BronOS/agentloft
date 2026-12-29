// What a person typed and is not on the disk yet, in this browser's own storage (IndexedDB): a closing window cannot wait
// for a save. A draft belongs to this origin, and to the daemon by its project's id, which is random. It is kept per
// window, so two windows on one file never write over each other's, and the next window takes over what one that is gone
// has left.

import type { LineEnds } from '@agentloft/sdk/protocol.gen.ts'
import { ownOf } from './names.ts'

export interface Draft {
  project: string
  path: string
  /** The pane it was typed in: agentloft may have given its file another name since. */
  file?: number
  generation?: number
  text: string
  /** What it was typed over. */
  revision: string
  lineEnds: LineEnds
  bom: boolean
  /** When, in ms since the epoch. */
  time: number
}

export interface Drafts {
  /** Opens the storage before it is needed: the first time takes a while. */
  warm(): void
  /** Whether it is kept: not in a browser without storage, or with a full one. */
  put(d: Draft): Promise<boolean>
  /** This window's draft of a file goes. */
  remove(project: string, path: string): Promise<void>
  /** Takes over the newest draft of a file that no window has any more: one under its name, or, with its pane, one typed
   * there under the name the file had then. `elsewhere`: its file has another name now, so it is not this one's. */
  claim(f: { project: string; path: string; id?: number; generation?: number }, elsewhere?: (d: Draft) => boolean): Promise<Draft | null>
  /** Files of a project have other names now: what any window typed in their panes goes along, and this window's text of
   * them, whichever pane that was typed in. `another`: it was typed in a pane of another file that is open. */
  follow(project: string, moves: readonly Move[], another: (d: Draft) => boolean): Promise<void>
  /** Gives a claimed draft back, for the next window that opens the file. */
  leave(d: Draft): Promise<void>
}

/** The drafts, but for the files plugins keep themselves (ADR 0070): what is typed there is in no storage of the browser's,
 * and the person is told that this window has the only copy. */
export function exceptOwn(all: Drafts): Drafts {
  return {
    ...all,
    warm: () => all.warm(),
    put: async (d) => !ownOf(d.path) && all.put(d),
    remove: async (project, path) => (ownOf(path) ? undefined : all.remove(project, path)),
    claim: async (f, elsewhere) => (ownOf(f.path) ? null : all.claim(f, elsewhere)),
    follow: (project, moves, another) => all.follow(project, moves, another),
    leave: async (d) => (ownOf(d.path) ? undefined : all.leave(d)),
  }
}

const NAME = 'agentloft-files'
const STORE = 'drafts'
/** How long another window has to say that it is there, and the storage to answer at all. */
const ANSWER_MS = 150
const STORAGE_MS = 3000

/** The file of a pane was `was` and is `path` now. */
export interface Move {
  was: string
  path: string
  file: number
  generation: number
}

/** A draft as it is kept: one window has one of a name. */
export type Row = Draft & { window: string }

/** What of a project's drafts goes, and what is kept in its place, when files get other names. All in one, for two may have
 * changed names. Nothing typed goes without another copy of it. */
export function renamed(all: readonly Row[], moves: readonly Move[], me: string, another: (d: Draft) => boolean): { gone: Row[]; put: Row[] } {
  const key = (r: Row) => JSON.stringify([r.path, r.window])
  const moveOf = (r: Row) =>
    moves.find((m) => r.file === m.file && r.generation === m.generation) ?? (r.window === me && !another(r) ? moves.find((m) => m.was === r.path) : undefined)
  const going = all.flatMap((r) => {
    const to = moveOf(r)
    return to && to.path !== r.path ? [{ r, to }] : []
  })
  const gone = going.map(({ r }) => r)
  const there = new Map(all.filter((r) => !gone.includes(r)).map((r) => [key(r), r]))
  const put = going.flatMap(({ r, to }) => {
    const now: Row = { ...r, path: to.path, file: to.file, generation: to.generation }
    const old = there.get(key(now))
    if (!old) return [now]
    // Its own window was faster.
    if (old.file === to.file && old.generation === to.generation) return []
    // Typed in another file that had the name: it stays, for the next window that opens one of that name.
    there.delete(key(now))
    return [{ ...old, window: anId() }, now]
  })
  return { gone, put }
}

const done = (tx: IDBTransaction) =>
  new Promise<void>((resolve, reject) => {
    const failed = () => reject(tx.error ?? new Error('not kept'))
    tx.addEventListener('complete', () => resolve())
    tx.addEventListener('abort', failed)
    tx.addEventListener('error', failed)
  })
const result = <T>(r: IDBRequest<T>) =>
  new Promise<T>((resolve, reject) => {
    r.addEventListener('success', () => resolve(r.result))
    r.addEventListener('error', () => reject(r.error))
  })
const inTime = <T>(p: Promise<T>) => {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error('no answer')), STORAGE_MS)))
  return Promise.race([p, late]).finally(() => clearTimeout(timer))
}

export interface DraftDeps {
  /** Absent where the browser has none; reading it may throw. */
  storage?: () => IDBFactory | undefined
  channel?: () => BroadcastChannel | null
  window?: string
}

const anId = () => Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, '0')).join('')

export function openDrafts(o: DraftDeps = {}): Drafts {
  const me = o.window ?? anId()
  const storage = o.storage ?? (() => globalThis.indexedDB)
  const channel = (o.channel ?? (() => (typeof BroadcastChannel === 'function' ? new BroadcastChannel(NAME) : null)))()
  const heard = new Set<(id: string) => void>()
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a channel of this origin's own has no target
  const say = (m: { ask: string[] } | { here: string }) => channel?.postMessage(m)
  channel?.addEventListener('message', (e: MessageEvent) => {
    const m = e.data as { ask?: unknown; here?: unknown } | null
    if (Array.isArray(m?.ask) && m.ask.includes(me)) say({ here: me })
    if (typeof m?.here === 'string') for (const l of heard) l(m.here)
  })

  let opened: Promise<IDBDatabase> | null = null
  const open = () =>
    (opened ??= new Promise<IDBDatabase>((resolve, reject) => {
      const r = storage()?.open(NAME, 1)
      if (!r) return reject(new Error('no storage'))
      r.addEventListener('upgradeneeded', () => r.result.createObjectStore(STORE, { keyPath: ['project', 'path', 'window'] }))
      r.addEventListener('success', () => {
        // A browser may close it under the page: the next use opens it again.
        r.result.addEventListener('close', () => void (opened = null))
        r.result.addEventListener('versionchange', () => {
          r.result.close()
          opened = null
        })
        resolve(r.result)
      })
      r.addEventListener('error', () => reject(r.error))
    }).catch((e: unknown) => {
      opened = null
      throw e
    }))
  const store = async (mode: IDBTransactionMode) => {
    const tx = (await open()).transaction(STORE, mode)
    return { tx, rows: tx.objectStore(STORE) }
  }

  /** The windows of these that answer. */
  const alive = (ids: string[]): Promise<Set<string>> =>
    new Promise((resolve) => {
      const here = new Set<string>()
      if (!channel) return resolve(here)
      const end = () => {
        clearTimeout(timer)
        heard.delete(hear)
        resolve(here)
      }
      const hear = (id: string) => {
        here.add(id)
        if (ids.every((x) => here.has(x))) end()
      }
      const timer = setTimeout(end, ANSWER_MS)
      heard.add(hear)
      say({ ask: ids })
    })

  // One thing at a time: a draft that goes never comes back by a write that was under way.
  let last: Promise<unknown> = Promise.resolve()
  const queued = <T>(job: () => Promise<T>): Promise<T> => {
    const p = last.then(() => inTime(job()))
    last = p.catch(() => {})
    return p
  }

  return {
    warm: () => void open().catch(() => {}),
    put: (d) =>
      queued(async () => {
        const { tx, rows } = await store('readwrite')
        const ended = done(tx)
        rows.put({ ...d, window: me } satisfies Row)
        await ended
        return true
      }).catch(() => false),
    remove: (project, path) =>
      queued(async () => {
        const { tx, rows } = await store('readwrite')
        const ended = done(tx)
        rows.delete([project, path, me])
        await ended
      }).catch(() => {}),
    leave: (d) =>
      queued(async () => {
        const { tx, rows } = await store('readwrite')
        const ended = done(tx)
        rows.put({ ...d, window: anId() } satisfies Row)
        await ended
      }).catch(() => {}),
    follow: (project, moves, another) =>
      queued(async () => {
        const { tx, rows } = await store('readwrite')
        const ended = done(tx)
        const all = (await result(rows.getAll(IDBKeyRange.bound([project], [project, []])))) as Row[]
        const { gone, put } = renamed(all, moves, me, another)
        for (const r of gone) rows.delete([project, r.path, r.window])
        for (const r of put) rows.put(r)
        await ended
      }).catch(() => {}),
    claim: ({ project, path, id, generation }, elsewhere = () => false) =>
      queued(async () => {
        const range = IDBKeyRange.bound([project], [project, []])
        const all = (await result((await store('readonly')).rows.getAll(range))) as Row[]
        const its = (r: Row) => (r.path === path && !elsewhere(r)) || (id !== undefined && r.file === id && r.generation === generation)
        const others = all.filter((r) => r.window !== me && its(r))
        if (!others.length) return null
        const here = await alive(others.map((r) => r.window))
        const { tx, rows } = await store('readwrite')
        const ended = done(tx)
        let got: Row | null = null
        for (const r of others.filter((x) => !here.has(x.window)).toSorted((a, b) => b.time - a.time)) {
          const key = [project, r.path, r.window]
          // Another new window may have taken it meanwhile.
          got = ((await result(rows.get(key))) as Row | undefined) ?? null
          if (!got) continue
          rows.delete(key)
          const pane = id === undefined || generation === undefined ? {} : { file: id, generation }
          rows.put({ ...got, path, ...pane, window: me } satisfies Row)
          break
        }
        await ended
        if (!got) return null
        const { window: _, ...draft } = got
        return { ...draft, path }
      }).catch(() => null),
  }
}
