// The notes on files as plain code: the text an agent gets, what is kept and where, and the desk between a page and it.

import { afterEach, describe, expect, it, vi } from 'vitest'
import type { NoteMark, NotesPage, Passage } from '../../plugins/pageFile.ts'
import type { SendTarget } from '../../agents/SendPanel.tsx'
import { tooLong } from '../../notes/compose.ts'
import { Desk } from '../../notes/desk.ts'
import { offered } from '../../notes/sending.tsx'
import { count, NotesStore, type Note as AnyNote } from '../../notes/store.ts'
import { Waiting } from '../../notes/waiting.ts'
import type { Session } from '../../session/session.ts'
import { compose, typedLine } from './compose.ts'
import { follow } from './desk.ts'
import { fileSubject } from './subject.ts'

type Note = AnyNote<Passage>
const PATH = 'src/a.ts'
const file = (path: string, project = 'p1') => fileSubject({ project, path })
const AT = file(PATH)
const on = (line: number, quote = `line ${line}`, over: Partial<Passage> = {}): Passage => ({ line, column: 0, endLine: line, endColumn: quote.length, quote, ...over })
const note = (id: number, line: number, text = `note ${id}`, over: Partial<Note> = {}): Note => ({ id, text, on: on(line), gone: false, ...over })

/** A browser's storage; `full`: it takes nothing. */
function storage(full = false) {
  const m = new Map<string, string>()
  return {
    m,
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => {
      if (full) throw new Error('QuotaExceededError')
      m.set(k, v)
    },
    removeItem: (k: string) => void m.delete(k),
  } as unknown as Storage & { m: Map<string, string> }
}

describe('the text an agent gets', () => {
  it('names the file, then the comment on all of it, then each note with its lines and text', () => {
    const notes = [note(1, 2, 'first\nsecond'), note(2, 5, 'why?', { on: on(5, 'a\nb', { endLine: 6, endColumn: 1 }) }), note(3, 9, 'gone', { gone: true })]
    expect(compose(PATH, { notes, whole: ' All of it ' })).toBe(`My notes on the file src/a.ts

On the whole file: All of it

1. Line 2:
   > line 2
   Note: first
         second

2. Lines 5 to 6:
   > a
   > b
   Note: why?

3. Text that is no longer there:
   > line 9
   Note: gone`)
    expect(compose(PATH, { notes: [], whole: ' \n ' })).toBeNull()
  })

  it('cuts a long quote, says a passage that ends at the start of a line is not on it, and has no control characters', () => {
    const long = Array.from({ length: 50 }, (_, i) => `l${i}`).join('\n')
    const got = compose(PATH, { notes: [note(1, 1, 'x\u001b[2J\u0007', { on: on(1, long, { endLine: 51, endColumn: 0 }) })], whole: '' })!
    expect(got).toContain('1. Lines 1 to 50:')
    expect(got).toContain('   > l39\n   > …\n   Note: x[2J')
    expect(got).not.toContain('l40')
    expect(compose(PATH, { notes: [note(1, 1, 'x', { on: on(1, 'y'.repeat(3000)) })], whole: '' })).toContain(`${'y'.repeat(2000)}\n   > …`)
  })

  it('types a line the send gate takes, whatever the path', () => {
    expect(typedLine('src/a.ts')).toBe('These are my notes on src/a.ts. Please go through each one.')
    for (const path of ['node_modules/@x/y.ts', 'a\nb', 'a\u202eb', 'x'.repeat(200)]) expect(typedLine(path)).toBe('These are my notes on this file. Please go through each one.')
    expect([tooLong('ы'.repeat(32_768)), tooLong('ы'.repeat(32_769))]).toEqual([false, true])
  })
})

describe('what is kept', () => {
  it('in the order of the text, for every window, and nothing once there is none', () => {
    const s = storage()
    const here = new NotesStore(s)
    const other = new NotesStore(s)
    expect(other.get(AT).notes).toEqual([])
    here.set(AT, { notes: [note(1, 9), note(2, 3)], whole: '' })
    expect(here.get(AT).notes.map((n) => n.id)).toEqual([2, 1])
    const heard = vi.fn()
    other.subscribe(heard)
    other.heard([...s.m.keys()][0]!)
    expect(heard).toHaveBeenCalledOnce()
    expect(other.get(AT)).toEqual(here.get(AT))
    expect(other.get(file(PATH, 'p2')).notes).toEqual([])
    here.set(AT, { notes: [], whole: ' ' })
    expect(s.m.size).toBe(0)
  })

  it('a storage that is full, missing or has something else in it: the notes live in the window', () => {
    for (const s of [storage(true), null]) {
      const store = new NotesStore(s)
      store.set(AT, { notes: [note(1, 1)], whole: '' })
      expect(count(store.get(AT))).toBe(1)
    }
    const s = storage()
    s.m.set('agentloft.notes.p1:src/a.ts', '{"notes":[{"id":1},null,7],"whole":4}')
    s.m.set('agentloft.notes.p1:b', 'not json')
    const store = new NotesStore(s)
    expect(store.get(AT)).toEqual({ notes: [], whole: '' })
    expect(store.get(file('b'))).toEqual({ notes: [], whole: '' })
  })

  it('what 0.4.0 kept is still there, and is kept the same, byte for byte', () => {
    // As 0.4.0 wrote it: a note on a later line written first, whose text is gone since, one that moved, and a comment.
    const key = 'agentloft.notes.p1:src/a.ts'
    const kept = String.raw`{"notes":[{"id":41,"text":"one\ntwo","on":{"line":3,"column":0,"endLine":3,"endColumn":6,"quote":"line 2"},"gone":false},{"id":7,"text":"Почему \"так\"?","on":{"line":9,"column":0,"endLine":10,"endColumn":2,"quote":"а «b»\n\tc"},"gone":true}],"whole":" All of it "}`
    const s = storage()
    s.m.set(key, kept)
    const d = new Desk(new NotesStore(s), AT)
    expect(d.notes()).toEqual({ notes: [note(41, 3, 'one\ntwo', { on: on(3, 'line 2') }), note(7, 9, 'Почему "так"?', { on: on(9, 'а «b»\n\tc', { endLine: 10, endColumn: 2 }), gone: true })], whole: ' All of it ' })
    d.setWhole(d.notes().whole)
    expect([...s.m]).toEqual([[key, kept]])

    // The same acts leave the same here.
    s.m.clear()
    const ids = vi.spyOn(crypto, 'getRandomValues').mockImplementationOnce((x) => ((x as Uint32Array)[0] = 6, x)).mockImplementationOnce((x) => ((x as Uint32Array)[0] = 40, x))
    const now = new Desk(new NotesStore(s), AT)
    const page = now.open({ show: () => {}, reveal: () => {} })
    page.takes(true)
    for (const [at, text] of [[on(9, 'а «b»\n\tc', { endLine: 10, endColumn: 2 }), 'Почему "так"?'], [on(2), 'one\ntwo']] as const) {
      page.selected(at, null)
      now.write()
      now.add(text)
    }
    page.moved([{ id: 7, gone: true }, { id: 41, ...on(3, 'line 2') }])
    now.setWhole(' All of it ')
    ids.mockRestore()
    expect([...s.m]).toEqual([[key, kept]])
  })

  it('two windows change what is there now, not what each saw last; a rename that both make moves them once', () => {
    const s = storage()
    const [a, b] = [new NotesStore(s), new NotesStore(s)]
    const add = (w: NotesStore, id: number) => w.change(AT, (now) => ({ ...now, notes: [...now.notes, note(id, id)] }))
    for (const w of [a, b]) w.get(AT)
    add(a, 1)
    add(b, 2)
    expect(b.get(AT).notes.map((n) => n.id)).toEqual([1, 2])
    a.change(AT, () => ({ notes: [], whole: 'Why?' }))
    add(b, 3)
    expect(b.get(AT)).toEqual({ notes: [note(3, 3)], whole: 'Why?' })
    a.now(AT)
    for (const w of [a, b]) follow(w, 'p1', [{ was: PATH, path: 'src/b.ts' }])
    expect(b.now(file('src/b.ts')).whole).toBe('Why?')
  })

  it('goes along to new names, also when two files change theirs with each other', () => {
    const store = new NotesStore(storage())
    store.set(file('a'), { notes: [note(1, 1)], whole: 'A' })
    store.set(file('b'), { notes: [note(2, 1)], whole: 'B' })
    follow(store, 'p1', [{ was: 'a', path: 'b' }, { was: 'b', path: 'a' }])
    expect(store.get(file('a')).whole).toBe('B')
    expect(store.get(file('b')).notes.map((n) => n.id)).toEqual([1])
  })

  it('what comes back stands beside what was written since', () => {
    const store = new NotesStore(storage())
    store.set(AT, { notes: [note(2, 1)], whole: 'new' })
    store.back(AT, { notes: [note(1, 5), note(2, 1, 'old')], whole: 'was' })
    expect(store.get(AT)).toEqual({ notes: [note(2, 1), note(1, 5)], whole: 'was\n\nnew' })
  })
})

function desk() {
  const store = new NotesStore(storage())
  const d = new Desk(store, AT)
  const shown: (NoteMark[] | null)[] = []
  const revealed: number[] = []
  const page: NotesPage = { show: (n) => shown.push(n), reveal: (id) => revealed.push(id) }
  d.subscribe(() => {})
  const tells = d.open(page)
  tells.takes(true)
  return { d, store, tells, shown, revealed }
}

describe('the desk', () => {
  it('a note is written on what is selected; the page hears where, never what', () => {
    const { d, tells, shown } = desk()
    tells.selected(on(3), { left: 1, top: 2, bottom: 3 })
    d.key()
    expect(d.view().writing?.on).toEqual(on(3))
    expect(shown.at(-1)).toEqual([{ id: 0, number: 0, ...on(3) }])
    expect(d.add('  ')).toBe(false)
    expect(d.add(' SECRET words ')).toBe(true)
    expect(d.notes().notes).toEqual([{ id: expect.any(Number), text: 'SECRET words', on: on(3), gone: false }])
    expect(d.view()).toMatchObject({ writing: null, panel: true })
    expect(shown.at(-1)).toEqual([{ id: d.notes().notes[0]!.id, number: 1, ...on(3) }])
    expect(JSON.stringify(shown)).not.toContain('SECRET')
  })

  it('with nothing selected the key goes to the whole file, and while a note is written it does nothing', () => {
    const { d, tells } = desk()
    d.key()
    expect(d.view()).toMatchObject({ panel: true, whole: 1, writing: null })
    tells.selected(on(1), null)
    d.key()
    d.keepDraft('half')
    d.key()
    expect([d.view().whole, d.draft]).toEqual([1, 'half'])
    d.cancel()
    tells.selected(on(2), null)
    d.write()
    expect(d.draft).toBe('')
  })

  it('notes move with their text without the page hearing of it again; one that is gone keeps its words', () => {
    const { d, store, tells, shown } = desk()
    store.set(AT, { notes: [note(1, 3), note(2, 8)], whole: '' })
    const told = shown.length
    tells.moved([{ id: 1, ...on(4) }, { id: 2, gone: true }, { id: 99, ...on(1) }])
    expect(d.notes().notes).toEqual([{ ...note(1, 4), on: on(4) }, { ...note(2, 8), gone: true }])
    expect(shown).toHaveLength(told)
    tells.moved([{ id: 2, ...on(8) }])
    expect(d.notes().notes[1]!.gone).toBe(false)
  })

  it('hears only the page it has now, and nothing of a selection from one that takes no notes', () => {
    const { d, store, tells } = desk()
    store.set(AT, { notes: [note(1, 3)], whole: '' })
    const next = d.open({ show: () => {}, reveal: () => {} })
    tells.moved([{ id: 1, gone: true }])
    tells.selected(on(1), null)
    next.selected(on(1), null)
    expect([d.notes().notes[0]!.gone, d.view().selected]).toEqual([false, null])
  })

  it('a page that takes no notes any more leaves the person the note they are writing', () => {
    const d = new Desk(new NotesStore(null), AT)
    const page = d.open({ show: () => {}, reveal: () => {} })
    page.takes(true)
    page.selected(on(3), null)
    d.write()
    d.keepDraft('half')
    page.takes(false)
    expect([d.view().writing?.on, d.draft]).toEqual([on(3), 'half'])
    expect(d.add('whole')).toBe(true)
  })

  it('a removed note comes back; sent ones go, but not what was written since', () => {
    const { d, store } = desk()
    store.set(AT, { notes: [note(1, 1), note(2, 2)], whole: 'all' })
    const back = d.remove(1)
    expect(d.notes().notes.map((n) => n.id)).toEqual([2])
    back()
    const was = d.notes()
    d.edit(2, 'changed')
    d.sent(was)
    expect(d.notes()).toEqual({ notes: [note(2, 2, 'changed')], whole: '' })
  })
})

const t = (terminal: number, status: SendTarget['status'] = 'waiting'): SendTarget => ({ terminal, title: `t${terminal}`, mark: 'C', status })

describe('where they go', () => {
  it('the first of these that can take a text, else the only one, else nobody is chosen', () => {
    expect(offered([t(1), t(2)], 2, 1)?.terminal).toBe(2)
    expect(offered([t(1), t(2, 'unknown')], 2, undefined, null)?.terminal).toBe(1)
    expect(offered([t(1), t(2)], 7, null)).toBeNull()
    expect(offered([], 1)).toBeNull()
  })
})

describe('notes that wait for their agent', () => {
  afterEach(() => (vi.useRealTimers(), vi.restoreAllMocks()))
  type Heard = (d: unknown) => void
  function waiting(queued: () => unknown[] = () => [], settled: () => unknown[] = () => []) {
    let heard: Heard | null = null
    let live: ((c: unknown) => void) | null = null
    let changed: (() => void) | null = null
    let waits = 1
    const client = { on: (_: string, f: Heard) => ((heard = f), () => {}) }
    const session = {
      client,
      onClient: (l: (c: unknown) => void) => ((live = l), () => {}),
      subscribe: (l: () => void) => ((changed = l), () => {}),
      getView: () => ({ model: { tabs: { p1: [{ terminal: 1, agent: { queued: waits } }] } } }),
      call: async () => ({ queued: queued(), settled: settled() }),
    } as unknown as Session
    const store = new NotesStore(storage())
    const w = new Waiting(session, store)
    let at = AT
    const add = (send: string) => w.add(send, { terminal: 1, title: '“a”', on: () => at, notes: { notes: [note(1, 1)], whole: '' }, text: 'x' })
    return {
      store, add, heard: (d: unknown) => heard?.(d), w,
      again: async () => (live?.(client), await vi.advanceTimersByTimeAsync(1000)),
      count: async (n: number) => ((waits = n), changed?.(), await vi.advanceTimersByTimeAsync(1000)),
      rename: (path: string) => void (at = file(path)),
    }
  }

  it('are gone once it took them, and back on the file when it never will', () => {
    const x = waiting()
    x.add('s1')
    x.heard({ send: 's1', terminal: 1, outcome: 'delivered' })
    expect(count(x.store.get(AT))).toBe(0)
    x.add('s2')
    x.heard({ send: 's2', terminal: 1, outcome: 'dropped', reason: 'closed' })
    expect(count(x.store.get(AT))).toBe(1)
  })

  it('an outcome that came first counts too', () => {
    const x = waiting()
    x.heard({ send: 's1', terminal: 1, outcome: 'dropped', reason: 'cleared' })
    x.add('s1')
    expect(count(x.store.get(AT))).toBe(1)
    x.heard({ send: 's2', terminal: 1, outcome: 'refused', reason: 'limited' })
    expect([x.w.early('s2'), x.w.early('s2')]).toEqual([{ kind: 'refused', reason: 'limited' }, null])
  })

  it('come back under the name the file has by then', () => {
    const x = waiting()
    x.add('s1')
    x.rename('src/b.ts')
    x.heard({ send: 's1', terminal: 1, outcome: 'dropped', reason: 'closed' })
    expect([count(x.store.get(AT)), count(x.store.get(file('src/b.ts')))]).toEqual([0, 1])
  })

  it('after the connection was away the daemon says what became of them, also of those that waited on', async () => {
    vi.useFakeTimers()
    let queued = [{ send: 's1' }, { send: 's3' }]
    const settled: unknown[] = [{ send: 's2', terminal: 1, outcome: 'delivered' }]
    const x = waiting(() => queued, () => settled)
    x.add('s1')
    x.add('s2')
    await x.again()
    expect(count(x.store.get(AT))).toBe(0)
    queued = []
    settled.push({ send: 's1', terminal: 1, outcome: 'dropped', reason: 'cleared' })
    await x.count(0)
    expect(count(x.store.get(AT))).toBe(1)
  })

  it('one that a daemon knows nothing of comes back', async () => {
    vi.useFakeTimers()
    const x = waiting()
    x.add('s1')
    await x.again()
    expect(count(x.store.get(AT))).toBe(1)
  })
})
