// A small daemon that keeps files as the real one does (a save names the version it goes over, and is refused over
// another), and one window on it at a time: what the tests of typed text run against.

import { ConnectionClosed, ProtocolError } from '@agentloft/sdk/client.ts'
import type { FileInfo } from '@agentloft/sdk/protocol.gen.ts'
import { vi } from 'vitest'
import { Documents } from '../src/files/documents.ts'
import { lineEnds } from '../src/files/typed.ts'
import { renamed, type Draft, type Drafts } from '../src/files/drafts.ts'
import type { Session } from '../src/session/session.ts'

const refused = (reason: string, message = 'no') => new ProtocolError('refused', message, undefined, undefined, reason)
export const nothing = () => {}
export const pane = (id: number, path: string, over: Partial<FileInfo> = {}): FileInfo => ({ id, project: 'p1', path, opener: { kind: 'plugin', plugin: 'dev.x', opener: 'e' }, preview: false, generation: 1, ...over })
const error = (reason: string, message = 'no') => new Response(JSON.stringify({ error: { code: 'refused', reason, message } }), { status: 409 })
export const run = (ms = 0) => vi.advanceTimersByTimeAsync(ms)
export const draft = (over: Partial<Draft> = {}): Draft => ({ project: 'p1', path: 'a.md', text: 'typed then', revision: 'v1', lineEnds: 'lf', bom: false, time: 5, ...over })

/** What a save put on the disk, and what was there. */
export interface Written {
  text: string
  was: string | undefined
  /** What was there came from somebody else. */
  theirs: boolean
}

/** The disk, the panes and one window on them. */
export function world(o: { full?: boolean; slow?: (() => Promise<void>) | undefined; claims?: () => Promise<void>; panes?: 'all taken' } = {}) {
  const disk = new Map<string, { text: string; rev: number; theirs: boolean }>()
  let rev = 0
  const write = (path: string, text: string, theirs = true) => void disk.set(path, { text, rev: ++rev, theirs })
  /** The folder of a file that is gone is there. */
  let folder = true
  write('a.md', 'one')
  write('b.md', 'other')
  let files: Record<number, FileInfo> = {}
  files[3] = pane(3, 'a.md')
  const tokens = new Map<string, () => Response | Promise<Response>>()
  const events = new Set<(e: { file: number; generation: number; save?: number }) => void>()
  const modelHeard = new Set<() => void>()
  const clientHeard = new Set<(c: unknown) => void>()
  let model: { files: typeof files; projects: { id: string }[] } = { files, projects: [{ id: 'p1' }] }
  const setFiles = (next: typeof files) => {
    files = next
    model = { ...model, files }
    for (const l of modelHeard) l()
  }
  const calls: { method: string; params: Record<string, unknown> }[] = []
  /** Every text that reached the disk through a save. */
  const saved: string[] = []
  const written: Written[] = []
  /** What this window sent that the disk does not have yet. */
  const flying = new Set<{ text: string; path: string; revision: unknown }>()
  const revisionOf = (path: string) => (disk.has(path) ? `v${disk.get(path)!.rev}` : undefined)
  let saves = 0
  let sending = 0
  let most = 0
  const s = {
    /** What happens to the next answers of a PUT, in order. */
    next: [] as ('lost before' | 'lost after' | 'cut after' | 'kept' | 'full' | (() => Promise<void>))[],
  }
  const stub = () => ({ connection: 1, on: (_: string, l: (e: { file: number; generation: number }) => void) => (events.add(l), () => void events.delete(l)) })
  let client: unknown = stub()
  const connect = (yes: boolean) => {
    client = yes ? stub() : null
    for (const l of clientHeard) l(client)
  }
  const told = (path: string, save?: number) => {
    const f = Object.values(files).find((x) => x.path === path)
    if (f) for (const l of events) l({ file: f.id, generation: f.generation, ...(save === undefined ? {} : { save }) })
  }
  const at = (p: Record<string, unknown>) => {
    const f = files[p.file as number]
    if (!f) throw new ProtocolError('badParams', 'no such file')
    if (f.generation !== p.generation) throw refused('changed')
    return f
  }
  const answer = (method: string, p: Record<string, unknown>): unknown => {
    switch (method) {
      case 'files.read': {
        const is = disk.get(at(p).path)
        if (!is) throw refused('notFound')
        const token = `r${tokens.size}`
        tokens.set(token, () => new Response(is.text))
        const length = new TextEncoder().encode(is.text).length
        return { size: length, revision: `v${is.rev}`, text: { utf8: true, lineEnds: lineEnds(is.text), bom: false }, ...(p.form ? { bytes: { token, length, cut: false } } : {}) }
      }
      case 'files.save': {
        const { path } = at(p)
        const token = `w${tokens.size}`
        const save = ++saves
        tokens.set(token, async () => {
          // Its pane shows the file under another name by now: the token is dead.
          if (files[p.file as number]?.path !== path && !disk.has(path)) return error('stale')
          const text = bodies.get(token)!
          const how = s.next.shift()
          const one = { text, path, revision: p.revision }
          flying.add(one)
          try {
            if (typeof how === 'function') await how()
          } finally {
            flying.delete(one)
          }
          if (how === 'lost before') throw new TypeError('cut off')
          if (how === 'full') return error('noSpace')
          const is = disk.get(path)
          if (!is && files[p.file as number]?.path !== path) return error('stale')
          if (!is && !folder) return error('notFound')
          if (revisionOf(path) !== p.revision) return error('stale')
          if (how === 'kept') {
            write(path, text, false)
            saved.push(text)
            return error('kept', 'somebody wrote at the same moment: the other text is beside it, as .al-kept-a.md')
          }
          written.push({ text, was: is?.text, theirs: is?.theirs ?? false })
          const lines = text.replaceAll('\r\n', '\n')
          const ends = is && lineEnds(is.text)
          write(path, ends === 'lf' ? lines : ends === 'crlf' ? lines.replaceAll('\n', '\r\n') : text, false)
          saved.push(text)
          told(path, save)
          if (how === 'cut after') connect(false)
          if (how === 'lost after' || how === 'cut after') throw new TypeError('cut off')
          return Response.json({ revision: `v${rev}`, size: text.length })
        })
        return { token, max: 5 << 20, save }
      }
      case 'files.keep':
        setFiles({ ...files, [p.file as number]: { ...at(p), preview: false } })
        return {}
      case 'files.open': {
        if (!disk.has(p.path as string)) throw refused('notFound', 'there is no such file')
        if (o.panes) throw new ProtocolError('limited', 'this project has too many files open')
        const f = pane(9, p.path as string)
        setFiles({ ...files, 9: f })
        return { kind: 'file', file: f }
      }
    }
    return {}
  }
  const bodies = new Map<string, string>()
  const kept = new Map<string, Draft>()
  /** What windows that are gone left. */
  const left = new Map<string, Draft>()
  /** By name, as long as one window left one of it. */
  const leave = (d: Draft) => void left.set(left.has(d.path) ? `${d.path} ${++nth}` : d.path, d)
  let nth = 0
  const never = new Promise<never>(() => {})
  /** A window of the person's. One that is gone hears nothing, and none of its calls are ever answered. */
  let now = 0
  const opened = () => {
    const me = ++now
    const here = async () => {
      await Promise.resolve()
      if (me !== now) await never
    }
    const session = {
      get client() {
        return me === now ? client : null
      },
      call: async (method: string, params: Record<string, unknown>) => {
        calls.push({ method, params })
        await here()
        if (!client) throw new ConnectionClosed()
        return answer(method, params)
      },
      onClient: (l: (c: unknown) => void) => (clientHeard.add(l), () => void clientHeard.delete(l)),
      subscribe: (l: () => void) => (modelHeard.add(l), () => void modelHeard.delete(l)),
      getView: () => ({ status: { kind: 'live' }, model, updated: false }),
    } as unknown as Session
    const drafts: Drafts = {
      warm: nothing,
      put: async (d) => {
        await o.slow?.()
        if (me !== now) return never
        return !o.full && (kept.set(d.path, d), true)
      },
      remove: async (_, path) => void (me === now && kept.delete(path)),
      claim: async (f, elsewhere = () => false) => {
        await o.claims?.()
        const its = (x: Draft) => (x.path === f.path && !elsewhere(x)) || (f.id !== undefined && x.file === f.id && x.generation === f.generation)
        const [key, d] = [...left].toSorted(([, x], [, y]) => y.time - x.time).find(([, x]) => its(x)) ?? []
        if (!d) return null
        left.delete(key!)
        const got = { ...d, path: f.path, ...(f.id === undefined || f.generation === undefined ? {} : { file: f.id, generation: f.generation }) }
        kept.set(f.path, got)
        return got
      },
      follow: async (_, moves, another) => {
        if (me !== now) return
        const all = [...[...kept.values()].map((d) => ({ ...d, window: 'me' })), ...[...left].map(([key, d]) => ({ ...d, window: key }))]
        const { gone, put } = renamed(all, moves, 'me', another)
        for (const r of gone) (r.window === 'me' ? kept : left).delete(r.window === 'me' ? r.path : r.window)
        for (const { window, ...d } of put) {
          if (window === 'me') kept.set(d.path, d)
          else left.set(window, d)
        }
      },
      leave: async (d) => leave(d),
    }
    return { session, docs: new Documents(session, { drafts, fetch, pause: async () => {} }) }
  }
  const fetch = (async (url: string, init?: RequestInit) => {
    if (!client) throw new TypeError('no connection')
    const token = url.slice(3)
    if (init?.method !== 'PUT') return tokens.get(token)!()
    bodies.set(token, new TextDecoder().decode(init.body as Uint8Array))
    most = Math.max(most, ++sending)
    try {
      return await tokens.get(token)!()
    } finally {
      sending--
    }
  }) as typeof globalThis.fetch
  let win = opened()
  const A = { project: 'p1', path: 'a.md' }
  /** A page on a file, as ViewFrame gives it. */
  const page = async (path = 'a.md', writes = true) => {
    const f = Object.values(files).find((x) => x.path === path)!
    const shown: { text: string; at: number }[] = []
    let late: (() => void) | null = null
    let held = false
    let hangs = false
    const { docs } = win
    const edits = docs.open(f, writes, { change: (text, n) => void shown.push({ text, at: n }), flush: async () => (hangs ? never : void (late?.(), (late = null))), hold: (on) => void (held = on) })
    const got = await docs.text(f, writes, new AbortController().signal, nothing)
    if (!('text' in got) || 'kind' in got) throw new Error(`no text: ${JSON.stringify(got)}`)
    shown.push({ text: got.text as string, at: got.at! })
    return {
      edits,
      shown,
      text: () => shown.at(-1)!.text,
      type: (text: string) => edits.edited(text, shown.at(-1)!.at),
      /** Nothing can be typed in it now. */
      held: () => held,
      /** It answers nothing. */
      hang: () => void (hangs = true),
      /** Typed, and handed over only when the page is asked. */
      late: (text: string) => void (late = () => edits.edited(text, shown.at(-1)!.at)),
    }
  }
  return {
    s, fetch, A, page, calls, saved, written, kept, left, write, told, setFiles,
    get docs() {
      return win.docs
    },
    get session() {
      return win.session
    },
    /** The texts on their way that the disk will take. */
    flying: () => [...flying].filter((x) => revisionOf(x.path) === x.revision).map((x) => x.text),
    /** The window is gone, as in a crash or a close. */
    crash: () => void now++,
    /** And the person opens another. */
    another: () => {
      for (const heard of [events, modelHeard, clientHeard]) heard.clear()
      for (const d of kept.values()) leave(d)
      kept.clear()
      flying.clear()
      win = opened()
    },
    live: () => client !== null,
    folder: (there: boolean) => void (folder = there),
    noProject: () => {
      model = { ...model, projects: [] }
      for (const l of modelHeard) l()
    },
    files: () => files,
    on: (path = 'a.md') => disk.get(path)?.text,
    theirs: (path = 'a.md') => disk.get(path)?.theirs === true,
    gone: (path = 'a.md') => void disk.delete(path),
    /** Renamed by agentloft: the disk, the pane and what is told of it, in the daemon's order. */
    rename: (from: string, to: string) => {
      const is = disk.get(from)!
      disk.delete(from)
      disk.set(to, { ...is, rev: ++rev })
      setFiles(Object.fromEntries(Object.entries(files).map(([id, f]) => [id, f.path === from ? { ...f, path: to } : f])))
      told(to)
    },
    view: () => win.docs.view(A),
    most: () => most,
    connect,
  }
}
