// What a person typed, on every way out: against a small daemon that keeps files as the real one does (a save names the
// version it goes over, and is refused over another).

import { ConnectionClosed, ProtocolError } from '@agentloft/sdk/client.ts'
import type { FileInfo } from '@agentloft/sdk/protocol.gen.ts'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Session } from '../session/session.ts'
import { Documents, SAVE_AFTER, whole, type Version } from './documents.ts'
import type { Draft, Drafts } from './drafts.ts'

const toasts = vi.hoisted(() => [] as string[])
vi.mock('../ui/toast.tsx', () => ({ toast: (words: string) => void toasts.push(words) }))

beforeEach(() => vi.useFakeTimers())
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  toasts.length = 0
})

const refused = (reason: string, message = 'no') => new ProtocolError('refused', message, undefined, undefined, reason)
const nothing = () => {}
const pane = (id: number, path: string, over: Partial<FileInfo> = {}): FileInfo => ({ id, project: 'p1', path, opener: { kind: 'plugin', plugin: 'dev.x', opener: 'e' }, preview: false, generation: 1, ...over })
const error = (reason: string, message = 'no') => new Response(JSON.stringify({ error: { code: 'refused', reason, message } }), { status: 409 })
const run = (ms = 0) => vi.advanceTimersByTimeAsync(ms)
const draft = (over: Partial<Draft> = {}): Draft => ({ project: 'p1', path: 'a.md', text: 'typed then', revision: 'v1', lineEnds: 'lf', bom: false, time: 5, ...over })

/** The disk, the panes and one window on them. */
function world(o: { full?: boolean; slow?: (() => Promise<void>) | undefined } = {}) {
  const disk = new Map<string, { text: string; rev: number }>()
  let rev = 0
  const write = (path: string, text: string) => void disk.set(path, { text, rev: ++rev })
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
  let saves = 0
  let sending = 0
  let most = 0
  const s = {
    /** What happens to the next answers of a PUT, in order. */
    next: [] as ('lost before' | 'lost after' | 'kept' | 'full' | (() => Promise<void>))[],
  }
  const stub = () => ({ connection: 1, on: (_: string, l: (e: { file: number; generation: number }) => void) => (events.add(l), () => void events.delete(l)) })
  let client: unknown = stub()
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
        return { size: length, revision: `v${is.rev}`, text: { utf8: true, lineEnds: 'lf', bom: false }, ...(p.form ? { bytes: { token, length, cut: false } } : {}) }
      }
      case 'files.save': {
        const { path } = at(p)
        const token = `w${tokens.size}`
        const save = ++saves
        tokens.set(token, async () => {
          const text = bodies.get(token)!
          const how = s.next.shift()
          if (typeof how === 'function') await how()
          if (how === 'lost before') throw new TypeError('cut off')
          if (how === 'full') return error('noSpace')
          const is = disk.get(path)
          if ((is ? `v${is.rev}` : undefined) !== p.revision) return error('stale')
          if (how === 'kept') {
            write(path, text)
            return error('kept', 'somebody wrote at the same moment: the other text is beside it, as .al-kept-a.md')
          }
          write(path, text)
          saved.push(text)
          told(path, save)
          if (how === 'lost after') throw new TypeError('cut off')
          return Response.json({ revision: `v${rev}`, size: text.length })
        })
        return { token, max: 5 << 20, save }
      }
      case 'files.keep':
        setFiles({ ...files, [p.file as number]: { ...at(p), preview: false } })
        return {}
      case 'files.open': {
        if (!disk.has(p.path as string)) throw refused('notFound', 'there is no such file')
        const f = pane(9, p.path as string)
        setFiles({ ...files, 9: f })
        return { file: f }
      }
    }
    return {}
  }
  const bodies = new Map<string, string>()
  const session = {
    get client() {
      return client
    },
    call: async (method: string, params: Record<string, unknown>) => {
      calls.push({ method, params })
      await Promise.resolve()
      if (!client) throw new ConnectionClosed()
      return answer(method, params)
    },
    onClient: (l: (c: unknown) => void) => (clientHeard.add(l), () => void clientHeard.delete(l)),
    subscribe: (l: () => void) => (modelHeard.add(l), () => void modelHeard.delete(l)),
    getView: () => ({ status: { kind: 'live' }, model, updated: false }),
  } as unknown as Session
  const kept = new Map<string, Draft>()
  /** What windows that are gone left. */
  const left = new Map<string, Draft>()
  const drafts: Drafts = {
    put: async (d) => {
      await o.slow?.()
      return !o.full && (kept.set(d.path, d), true)
    },
    remove: async (_, path) => void kept.delete(path),
    claim: async (_, path) => {
      const d = left.get(path) ?? null
      left.delete(path)
      if (d) kept.set(path, d)
      return d
    },
    leave: async (d) => void left.set(d.path, d),
  }
  const fetch = (async (url: string, init?: RequestInit) => {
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
  const docs = new Documents(session, { drafts, fetch, pause: async () => {} })
  const A = { project: 'p1', path: 'a.md' }
  /** A page on a file, as ViewFrame gives it. */
  const page = async (path = 'a.md', writes = true) => {
    const f = Object.values(files).find((x) => x.path === path)!
    const shown: { text: string; at: number }[] = []
    let late: (() => void) | null = null
    const edits = docs.open(f, writes, { change: (text, n) => void shown.push({ text, at: n }), flush: async () => void (late?.(), (late = null)) })
    const got = await docs.text(f, writes, new AbortController().signal, nothing)
    if (!('text' in got) || 'kind' in got) throw new Error(`no text: ${JSON.stringify(got)}`)
    shown.push({ text: got.text as string, at: got.at! })
    return {
      edits,
      shown,
      text: () => shown.at(-1)!.text,
      type: (text: string) => edits.edited(text, shown.at(-1)!.at),
      /** Typed, and handed over only when the page is asked. */
      late: (text: string) => void (late = () => edits.edited(text, shown.at(-1)!.at)),
    }
  }
  return {
    s, docs, session, fetch, A, page, calls, saved, kept, left, write, told, setFiles,
    noProject: () => {
      model = { ...model, projects: [] }
      for (const l of modelHeard) l()
    },
    files: () => files,
    on: (path = 'a.md') => disk.get(path)?.text,
    gone: (path = 'a.md') => void disk.delete(path),
    view: () => docs.view(A),
    most: () => most,
    connect: (yes: boolean) => {
      client = yes ? stub() : null
      for (const l of clientHeard) l(client)
    },
  }
}

const version = (v: Version | 'gone' | undefined) => (v === undefined || v === 'gone' ? v : v.text)

/** The person typed, and somebody else wrote to the file. */
async function conflict() {
  const w = world()
  const p = await w.page()
  p.type('mine')
  w.write('a.md', 'theirs')
  w.told('a.md')
  await run(SAVE_AFTER * 3)
  expect(w.on()).toBe('theirs')
  const c = w.view()!.conflict!
  expect(version(c.disk)).toBe('theirs')
  expect(w.view()).toMatchObject({ text: 'mine', unsaved: true })
  expect(w.kept.get('a.md')?.text).toBe('mine')
  return { w, p, disk: c.disk }
}

describe('saving', () => {
  it('waits a second after the last edit, and saves on leaving at once', async () => {
    const w = world()
    const p = await w.page()
    p.type('one 1')
    expect(w.view()).toMatchObject({ unsaved: true, text: 'one 1' })
    await run(SAVE_AFTER - 100)
    p.type('one 12')
    await run(SAVE_AFTER - 100)
    expect(w.saved).toEqual([])
    await run(200)
    expect(w.saved).toEqual(['one 12'])
    expect(w.view()).toMatchObject({ unsaved: false, said: 'saved', conflict: null })
    expect(w.kept.size).toBe(0)
    p.type('one 123')
    p.edits.save(false)
    await run()
    expect(w.on()).toBe('one 123')
  })

  it('sends one text at a time, each over the version the last one made', async () => {
    const w = world()
    const p = await w.page()
    let go = nothing
    w.s.next.push(() => new Promise((r) => (go = r)))
    p.type('a')
    p.edits.save(true)
    await run()
    for (const t of ['ab', 'abc']) {
      p.type(t)
      p.edits.save(true)
    }
    await run()
    expect(w.calls.filter((c) => c.method === 'files.save')).toHaveLength(1)
    go()
    await run(SAVE_AFTER)
    expect(w.on()).toBe('abc')
    expect(w.most()).toBe(1)
    expect(w.view()).toMatchObject({ unsaved: false, conflict: null })
  })

  it('keeps the text of a save that fails, says why, and saves it when asked again', async () => {
    const w = world()
    const p = await w.page()
    w.s.next.push('full')
    p.type('mine')
    await run(SAVE_AFTER)
    expect(w.view()).toMatchObject({ unsaved: true, text: 'mine', failed: 'The disk is full.' })
    expect(w.kept.get('a.md')?.text).toBe('mine')
    w.docs.save(w.A)
    await run()
    expect(w.on()).toBe('mine')
    expect(w.view()).toMatchObject({ unsaved: false, failed: null })
  })

  it('reads the file when an answer was lost: written, it is saved; not written, it is sent again', async () => {
    for (const how of ['lost after', 'lost before'] as const) {
      const w = world()
      const p = await w.page()
      w.s.next.push(how)
      p.type('mine')
      await run(SAVE_AFTER)
      expect(w.on(), how).toBe('mine')
      expect(w.saved, how).toEqual(['mine'])
      expect(w.view(), how).toMatchObject({ unsaved: false, conflict: null })
    }
  })

  it('a lost answer over a file somebody changed since is a conflict, never a second write', async () => {
    const w = world()
    const p = await w.page()
    w.s.next.push(async () => {
      w.write('a.md', 'theirs')
      throw new TypeError('cut off')
    })
    p.type('mine')
    await run(SAVE_AFTER)
    expect(w.on()).toBe('theirs')
    expect(version(w.view()?.conflict?.disk)).toBe('theirs')
  })

  it('a page whose opener does not write changes nothing', async () => {
    const w = world()
    const p = await w.page('a.md', false)
    p.type('mine')
    p.edits.save(true)
    await run(SAVE_AFTER * 2)
    expect(w.view()).toMatchObject({ text: 'one', unsaved: false })
    expect(w.calls.some((c) => c.method === 'files.save')).toBe(false)
  })

  it('takes no edit over a text the page was never given', async () => {
    const w = world()
    const p = await w.page()
    p.edits.edited('mine', p.shown.at(-1)!.at + 1)
    await run(SAVE_AFTER)
    expect(w.on()).toBe('one')
  })

  it('typing keeps a preview', async () => {
    const w = world()
    w.setFiles({ 3: pane(3, 'a.md', { preview: true }) })
    const p = await w.page()
    p.type('mine')
    await run()
    expect(w.files()[3]!.preview).toBe(false)
  })
})

describe('a file changed on disk', () => {
  it('shows the new text when nothing was typed', async () => {
    const w = world()
    const p = await w.page()
    w.write('a.md', 'two')
    w.told('a.md')
    await run()
    expect(p.text()).toBe('two')
    expect(w.view()).toMatchObject({ said: 'changed', unsaved: false })
    await run(8000)
    expect(w.view()?.said).toBe(null)
  })

  it('is a conflict when something was: typing and leaving save nothing over it', async () => {
    const { w, p } = await conflict()
    p.type('mine too')
    p.edits.save(false)
    p.edits.save(true)
    await w.docs.leaving()
    await run(SAVE_AFTER * 2)
    expect(w.on()).toBe('theirs')
    expect(w.view()).toMatchObject({ text: 'mine too', unsaved: true })
  })

  it('Keep mine writes over the version shown, and over no later one', async () => {
    const { w, disk } = await conflict()
    w.write('a.md', 'theirs again')
    const kept = w.docs.keepMine(w.A, disk)
    await run()
    expect(await kept).toBe(false)
    expect(w.on()).toBe('theirs again')
    const now = w.view()!.conflict!.disk
    expect(version(now)).toBe('theirs again')
    const again = w.docs.keepMine(w.A, now)
    await run()
    expect(await again).toBe(true)
    expect(w.on()).toBe('mine')
    expect(w.kept.size).toBe(0)
  })

  it('Take the one on disk gives the page that text, and an edit that crossed it is not lost', async () => {
    const { w, p } = await conflict()
    const before = p.shown.at(-1)!.at
    w.docs.take(w.A)
    await run()
    expect(p.text()).toBe('theirs')
    expect(w.view()).toMatchObject({ text: 'theirs', unsaved: false, conflict: null })
    expect(w.kept.size).toBe(0)
    // Typed over the older text, on its way when the person chose.
    p.edits.edited('mine and more', before)
    await run(SAVE_AFTER * 2)
    expect(w.on()).toBe('theirs')
    expect(w.view()).toMatchObject({ text: 'mine and more', unsaved: true })
    expect(version(w.view()!.conflict!.disk)).toBe('theirs')
  })

  it('settles by itself when both are the same text', async () => {
    const w = world()
    const p = await w.page()
    p.type('mine')
    w.write('a.md', 'mine')
    w.told('a.md')
    await run()
    expect(w.view()).toMatchObject({ unsaved: false, conflict: null, said: 'saved' })
  })

  it('names the file that holds a second text', async () => {
    const w = world()
    const p = await w.page()
    w.s.next.push('kept')
    p.type('mine')
    await run(SAVE_AFTER)
    expect(w.view()?.conflict?.other).toBe('.al-kept-a.md')
  })

  it('gone, it is made again only when the person says so', async () => {
    const w = world()
    const p = await w.page()
    p.type('mine')
    w.gone()
    await run(SAVE_AFTER * 3)
    expect(w.on()).toBe(undefined)
    expect(w.view()?.conflict?.disk).toBe('gone')
    const made = w.docs.keepMine(w.A, 'gone')
    await run()
    expect(await made).toBe(true)
    expect(w.on()).toBe('mine')
  })
})

describe('the ways out', () => {
  it('a page that goes and comes back has what was typed', async () => {
    const w = world()
    const p = await w.page()
    w.connect(false)
    p.type('mine')
    p.edits.end()
    await run(SAVE_AFTER * 5)
    expect(w.on()).toBe('one')
    expect(w.kept.get('a.md')?.text).toBe('mine')
    // The daemon has other numbers for its panes now.
    w.connect(true)
    w.setFiles({ 7: pane(7, 'a.md', { generation: 5 }) })
    const again = await w.page()
    expect(again.text()).toBe('mine')
    await run()
    expect(w.on()).toBe('mine')
    expect(w.view()).toMatchObject({ unsaved: false, conflict: null })
  })

  it('typed in the last moment of a page that is gone, it still counts, unless the next page was typed in', async () => {
    const w = world()
    const old = await w.page()
    old.edits.end()
    old.type('last words')
    expect(w.view()?.text).toBe('last words')
    const now = await w.page()
    now.type('newer')
    old.type('older')
    expect(w.view()?.text).toBe('newer')
    // The other way round, the later page's last words are the latest.
    now.edits.end()
    const third = await w.page()
    third.edits.end()
    third.type('latest')
    expect(w.view()?.text).toBe('latest')
  })

  it('a preview another window gave to the next file opens again', async () => {
    const w = world()
    w.setFiles({ 3: pane(3, 'a.md', { preview: true }) })
    const p = await w.page()
    // The other window was first: this one's keep is for a generation that is over.
    w.setFiles({ 3: pane(3, 'b.md', { preview: true, generation: 2 }) })
    p.edits.end()
    p.type('mine')
    await run(SAVE_AFTER * 2)
    expect(w.calls.find((c) => c.method === 'files.open')?.params).toEqual({ project: 'p1', path: 'a.md', keep: true })
    expect(w.on()).toBe('mine')
    expect(w.on('b.md')).toBe('other')
  })

  it('closing saves first what the page has not handed over yet', async () => {
    const w = world()
    const p = await w.page()
    expect(w.docs.closing({ file: 3, generation: 2 })).toBe(null)
    p.late('mine')
    const may = w.docs.closing({ file: 3, generation: 1 })!
    await run()
    expect(await may).toBe(true)
    expect(w.on()).toBe('mine')
  })

  it('closing asks when the text cannot be saved; without saving, only the draft goes too', async () => {
    const w = world()
    const p = await w.page()
    w.connect(false)
    p.type('mine')
    await run()
    const may = w.docs.closing({ file: 3, generation: 1 })!
    await run(6000)
    expect(await may).toBe(false)
    expect(w.view()?.asking).toBe(true)
    w.docs.answer(w.A, false)
    expect(w.view()).toMatchObject({ asking: false, text: 'mine', unsaved: true })
    w.docs.answer(w.A, true)
    await run()
    expect(p.text()).toBe('one')
    expect(w.kept.size).toBe(0)
  })

  it('a window that goes hands over, saves, and has a draft of what it could not save', async () => {
    const w = world()
    const p = await w.page()
    p.late('mine')
    const left = w.docs.leaving()
    await run()
    await left
    expect(w.on()).toBe('mine')
    w.connect(false)
    p.late('mine 2')
    const offline = w.docs.leaving()
    await run()
    await offline
    expect(w.kept.get('a.md')?.text).toBe('mine 2')
    expect(w.docs.loose()).toBe(false)
  })

  it('without storage it says that nothing else has the text', async () => {
    const w = world({ full: true })
    const p = await w.page()
    w.connect(false)
    p.type('mine')
    await run()
    expect(w.view()?.loose).toBe(true)
    expect(w.docs.loose()).toBe(true)
  })
})

/** An agent wrote in the moment before the page handed over what was typed. */
async function crossed(o: Parameters<typeof world>[0] = {}) {
  const w = world(o)
  const p = await w.page()
  const before = p.shown.at(-1)!.at
  w.write('a.md', 'theirs')
  w.told('a.md')
  await run()
  p.edits.edited('mine', before)
  await run(SAVE_AFTER)
  expect(version(w.view()?.conflict?.disk)).toBe('theirs')
  return { w, p }
}

describe('typed over a text that was gone by then', () => {
  it('only a choice ends the conflict: no later look at the disk does', async () => {
    const { w, p } = await crossed()
    w.told('a.md')
    await run(SAVE_AFTER * 2)
    w.connect(false)
    w.connect(true)
    await run(SAVE_AFTER * 2)
    p.type('mine and more')
    // Nor one after the disk said something else in between.
    w.write('a.md', 'third')
    w.told('a.md')
    await run(SAVE_AFTER * 2)
    w.write('a.md', 'theirs')
    w.told('a.md')
    await run(SAVE_AFTER * 2)
    expect(w.on()).toBe('theirs')
    expect(w.saved).toEqual([])
    const kept = w.docs.keepMine(w.A, w.view()!.conflict!.disk)
    await run()
    expect(await kept).toBe(true)
    expect(w.on()).toBe('mine and more')
  })

  it('its draft never says that the file is as it was, and the save key alone writes nothing', async () => {
    const { w } = await crossed()
    const d = w.kept.get('a.md')!
    const next = world()
    next.write('a.md', 'theirs')
    next.left.set('a.md', d)
    const p = await next.page()
    expect(next.view()!.base.revision).not.toBe((next.view()!.conflict!.disk as Version).revision)
    p.edits.save(true)
    await run(SAVE_AFTER)
    expect(next.on()).toBe('theirs')
    expect(w.on()).toBe('theirs')
  })
})

describe('what was typed and then undone', () => {
  it('is not taken back when the answer to the save before the undo is lost', async () => {
    const w = world()
    const p = await w.page()
    w.s.next.push(async () => {
      p.type('one')
      // Written, and no answer comes.
      w.write('a.md', 'mine')
      throw new TypeError('cut off')
    })
    p.type('mine')
    await run(SAVE_AFTER * 3)
    expect(w.on()).toBe('one')
    expect(p.text()).toBe('one')
    expect(w.view()).toMatchObject({ text: 'one', unsaved: false, conflict: null })
  })
})

describe('a file that is gone and wanted back', () => {
  it('is not saved until it is there, whatever its text', async () => {
    const w = world()
    const p = await w.page()
    w.connect(false)
    p.type('mine')
    w.gone()
    w.connect(true)
    await run(SAVE_AFTER * 3)
    p.type('one')
    await run(SAVE_AFTER * 3)
    expect(w.view()?.conflict?.disk).toBe('gone')
    w.s.next.push('full')
    const made = w.docs.keepMine(w.A, 'gone')
    await run()
    expect(await made).toBe(false)
    expect(w.view()).toMatchObject({ unsaved: true, failed: 'The disk is full.' })
    expect(w.view()?.said).not.toBe('saved')
    expect(w.kept.get('a.md')?.text).toBe('one')
    expect(w.docs.loose()).toBe(false)
    w.docs.save(w.A)
    await run()
    expect(w.on()).toBe('one')
    expect(w.view()).toMatchObject({ unsaved: false, said: 'saved' })
  })
})

describe('closing', () => {
  it('what a page says after the person closed its pane opens nothing again', async () => {
    const w = world()
    const p = await w.page()
    const may = w.docs.closing({ file: 3, generation: 1 })!
    await run()
    expect(await may).toBe(true)
    w.setFiles({})
    p.edits.end()
    p.type('one\n')
    await run(SAVE_AFTER * 2)
    expect(w.calls.some((c) => c.method === 'files.open')).toBe(false)
    expect(w.on()).toBe('one')
  })

  it('nor what it says in the moment before the pane is gone', async () => {
    const w = world()
    const p = await w.page()
    const may = w.docs.closing({ file: 3, generation: 1 })!
    await run()
    await may
    p.type('one\n')
    w.setFiles({})
    await run(SAVE_AFTER * 2)
    expect(w.calls.some((c) => c.method === 'files.open')).toBe(false)
    expect(w.kept.size).toBe(0)
  })

  it('a close that did not happen loses nothing typed later', async () => {
    const w = world()
    const p = await w.page()
    await Promise.all([w.docs.closing({ file: 3, generation: 1 })!, run()])
    p.type('mine')
    await run(SAVE_AFTER)
    expect(w.on()).toBe('mine')
  })
})

describe('text whose pane cannot come back', () => {
  it('is said, once', async () => {
    for (const how of ['the file', 'the project'] as const) {
      toasts.length = 0
      const w = world()
      const p = await w.page()
      w.connect(false)
      p.type('mine')
      p.edits.end()
      if (how === 'the file') w.gone()
      else w.noProject()
      w.setFiles({})
      w.connect(true)
      await run(SAVE_AFTER * 2)
      w.setFiles({})
      await run(SAVE_AFTER)
      expect(toasts, how).toHaveLength(1)
      expect(toasts[0], how).toContain('a.md')
    }
  })
})

describe('before a window goes', () => {
  it('a draft that could not be written is tried again', async () => {
    const o = { full: true }
    const w = world(o)
    const p = await w.page()
    w.connect(false)
    p.type('mine')
    await run()
    expect(w.docs.loose()).toBe(true)
    o.full = false
    await Promise.all([w.docs.leaving(), run()])
    expect(w.kept.get('a.md')?.text).toBe('mine')
    expect(w.docs.loose()).toBe(false)
  })

  it('the latest text is loose while it is still being written', async () => {
    const o: Parameters<typeof world>[0] = {}
    const w = world(o)
    const p = await w.page()
    w.connect(false)
    p.type('first')
    await run()
    expect(w.docs.loose()).toBe(false)
    let go = nothing
    o.slow = () => new Promise((r) => (go = r))
    p.type('second')
    await run()
    expect(w.docs.loose()).toBe(true)
    o.slow = undefined
    go()
    await run()
    expect(w.docs.loose()).toBe(false)
  })

  it('the app asks as a browser does when the only copy would be lost', async () => {
    for (const [app, asks] of [['browser', true], ['app', true], ['an app too old to ask', false]] as const) {
      vi.resetModules()
      const bridge = app === 'browser' ? null : app === 'app' ? { onLeaving: () => nothing } : {}
      vi.doMock('@agentloft/sdk/bridge.ts', () => ({ appWindow: bridge }))
      const heard = new Map<string, (e: Event) => void>()
      vi.stubGlobal('addEventListener', (type: string, l: (e: Event) => void) => void heard.set(type, l))
      const w = world()
      vi.stubGlobal('fetch', w.fetch)
      const fresh = await import('./documents.ts')
      const docs = fresh.documentsOf(w.session)
      w.connect(false)
      const edits = docs.open(w.A, true, { change: nothing, flush: async () => {} })
      w.connect(true)
      const got = (await docs.text({ id: 3, generation: 1, ...w.A }, true, new AbortController().signal, nothing)) as { at: number }
      w.connect(false)
      edits.edited('mine', got.at)
      await run()
      const e = new Event('beforeunload', { cancelable: true })
      heard.get('beforeunload')?.(e)
      expect(e.defaultPrevented, app).toBe(asks)
      vi.unstubAllGlobals()
      vi.doUnmock('@agentloft/sdk/bridge.ts')
    }
  })
})

describe('a draft an earlier window left', () => {
  it('is offered, and goes to the disk only when the person says so', async () => {
    const w = world()
    w.left.set('a.md', draft())
    const p = await w.page()
    expect(p.text()).toBe('typed then')
    expect(w.view()?.conflict).toMatchObject({ draft: 5 })
    p.edits.save(false)
    await w.docs.leaving()
    await run(SAVE_AFTER * 2)
    expect(w.on()).toBe('one')
    // The save key accepts it: the file is as it was then.
    p.edits.save(true)
    await run()
    expect(w.on()).toBe('typed then')
    expect(w.kept.size).toBe(0)
  })

  it('over a file changed since, the save key alone is not enough', async () => {
    const w = world()
    w.write('a.md', 'changed since')
    w.left.set('a.md', draft())
    const p = await w.page()
    p.edits.save(true)
    await run(SAVE_AFTER)
    expect(w.on()).toBe('changed since')
    expect(version(w.view()?.conflict?.disk)).toBe('changed since')
  })

  it('that says what the disk says is nothing to ask about', async () => {
    const w = world()
    w.left.set('a.md', draft({ text: 'one' }))
    await w.page()
    await run()
    expect(w.view()?.conflict).toBe(null)
    expect(w.kept.size + w.left.size).toBe(0)
  })

  it('is offered for a file that is gone', async () => {
    const w = world()
    w.gone()
    w.left.set('a.md', draft())
    await w.docs.gone(w.A)
    expect(w.view()).toMatchObject({ text: 'typed then', unsaved: true, conflict: { disk: 'gone' } })
  })
})

it('a file made again has its line ends and its mark', () => {
  expect(whole('a\nb', { utf8: true, lineEnds: 'crlf', bom: true })).toBe('\ufeffa\r\nb')
  expect(whole('a\nb', undefined)).toBe('a\nb')
})
