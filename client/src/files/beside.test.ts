// What a page reaches beside its file, as the window has it done: what the daemon is asked, what the person is asked and told,
// and what the page hears.

import { ConnectionClosed, ProtocolError } from '@agentloft/sdk/client.ts'
import type { FilesOpened } from '@agentloft/sdk/protocol.gen.ts'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { createElement } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Call } from '../main/actions.ts'
import { Toasts } from '../ui/toast.tsx'
import { Line, nearFile, PICTURES_AT_ONCE, PICTURES_OF_ONE, webAddress } from './beside.ts'

const system = vi.hoisted(() => ({ opens: false }))
vi.mock('./system.ts', async (original) => ({
  ...(await original<object>()),
  get openInSystem() {
    return system.opens ? async () => {} : null
  },
}))

let before = 0
beforeEach(() => {
  render(createElement(Toasts))
  before = document.querySelectorAll('.al-toast').length
})
afterEach(() => {
  vi.useRealTimers()
  cleanup()
  document.body.replaceChildren()
})
const told = () => [...document.querySelectorAll('.al-toast')].slice(before).map((t) => t.textContent)
const settled = () => act(() => new Promise((r) => setTimeout(r, 5)))

const refused = (reason?: string, code: 'failed' | 'refused' = 'failed', retryMs?: number) => new ProtocolError(code, 'WORDS-OF-THE-DAEMON', retryMs, undefined, reason)
const busy = (ms: number) => new ProtocolError('limited', 'busy', ms)
const never = new AbortController().signal
const FILE = { id: 3, project: 'p1', path: 'docs/a.md', opener: { kind: 'plugin', plugin: 'dev.x', opener: 'md' }, preview: false, generation: 2 }
const opened = { kind: 'file', file: { ...FILE, id: 4, path: 'docs/x.md' } } as unknown as FilesOpened
const NOT_THERE = { code: 'failed', reason: 'notFound', message: 'there is no such file' }

const turn = <T,>(list: T[], n: number) => list[Math.min(n, list.length - 1)]
const missing = (makes?: string) => ({ kind: 'missing', ...(makes ? { makes } : {}) })
const added = () => Response.json({ path: 'images/a (2).png' })
const press = async (name: string) => {
  const button = screen.getByRole<HTMLButtonElement>('button', { name })
  // A yes takes no click in its first second.
  while (button.disabled) await act(() => new Promise((r) => setTimeout(r, 50)))
  fireEvent.click(button)
  await settled()
}

/** `answers`: of each method, in turn; the last one repeats. `served`: of `/d/` and `/u/`, the same way. */
function world(answers: Partial<Record<string, unknown[]>> = {}, served: ((url: string, init?: RequestInit) => Response | Promise<Response>)[] = []) {
  const calls: [string, unknown][] = []
  const asked: [string, unknown][] = []
  const did: unknown[] = []
  const pauses: number[] = []
  const views: (() => void)[] = []
  const model = { projects: [{ id: 'p1', name: 'lab' }], files: { 3: FILE } as Record<number, unknown>, plugins: [{ id: 'dev.x', name: 'Notes' }] }
  const session = {
    call: (async (method: string, params: unknown) => {
      const a = turn(answers[method] ?? [], calls.filter(([m]) => m === method).length)
      calls.push([method, params])
      const is = typeof a === 'function' ? await (a as () => unknown)() : a
      if (is instanceof Error) throw is
      return is
    }) as Call,
    getView: () => ({ model }) as never,
    subscribe: (heard: () => void) => (views.push(heard), () => {}),
  }
  const actions = {
    showOpened: async (what: FilesOpened, project: string) => void did.push([what, project]),
    openAddress: async (...a: [string, number?]) => void did.push(a),
  }
  /** What links were asked about, and the person's answers to come. */
  const doubts: { by: readonly [string, string]; about: unknown; signal?: AbortSignal; answer: (yes: boolean) => void }[] = []
  const notices = { ask: (by: readonly [string, string], about: unknown, signal?: AbortSignal) => new Promise<boolean>((answer) => void doubts.push({ by, about, answer, ...(signal ? { signal } : {}) })) }
  const fetch = (async (url: unknown, init?: RequestInit) => {
    asked.push([String(url), init?.body])
    return turn(served, asked.length - 1)!(String(url), init)
  }) as typeof globalThis.fetch
  const near = (generation = 2, id = 3) => nearFile({ id, generation }, { session, actions, notices, fetch, pause: async (ms) => void pauses.push(ms) })
  return { calls, asked, did, actions, doubts, pauses, model, near, views, methods: () => calls.map(([m]) => m) }
}
const at = { file: 3, generation: 2 }
const PNG = { token: 't', length: 2, type: 'image/png' }
const two = () => new Response(new Uint8Array([1, 2]))
const status = (n: number) => () => new Response(null, { status: n })

describe('a picture near the file', () => {
  it('comes by its token, with its type', async () => {
    const w = world({ 'files.picture': [PNG] }, [two])
    const got = await w.near().picture('images/a.png', never)
    expect('bytes' in got && [got.type, new Uint8Array(got.bytes)]).toEqual(['image/png', new Uint8Array([1, 2])])
    expect([w.calls, w.asked[0]![0]]).toEqual([[['files.picture', { ...at, path: 'images/a.png' }]], '/d/t'])
  })

  it('is one that is not there, whatever the daemon has against it, and in no word of the daemon’s', async () => {
    for (const e of [refused('notFound'), refused('outside', 'refused'), refused(undefined, 'refused')]) expect(await world({ 'files.picture': [e] }).near().picture('x', never)).toEqual({ error: NOT_THERE })
    expect(await world({ 'files.picture': [refused('changed')] }).near().picture('x', never)).toMatchObject({ error: { code: 'unavailable' } })
    expect(await world({ 'files.picture': [new ConnectionClosed('x')] }).near().picture('x', never)).toMatchObject({ error: { code: 'unavailable' } })
    expect(JSON.stringify(await world({ 'files.picture': [refused('odd')] }).near().picture('x', never))).not.toContain('DAEMON')
    expect(told()).toEqual([])
  })

  it('is asked for again when the daemon is busy, with a new token after a 429, and not for ever when it keeps changing', async () => {
    const w = world({ 'files.picture': [busy(700), { ...PNG, token: 'a' }, { ...PNG, token: 'b' }] }, [status(429), two])
    expect(await w.near().picture('x', never)).toHaveProperty('bytes')
    expect([w.asked.map(([u]) => u), w.pauses]).toEqual([['/d/a', '/d/b'], [700, 150]])
    const cut = world({ 'files.picture': [PNG] }, [status(204)])
    expect(await cut.near().picture('x', never)).toMatchObject({ error: { code: 'failed', reason: 'stale' } })
    expect(cut.calls).toHaveLength(4)
    const full = world({ 'files.picture': [PNG] }, [status(429)])
    expect(await full.near().picture('x', never)).toMatchObject({ error: { code: 'limited' } })
  })

  it('one that is given up leaves its place at once, though no answer came; its token is spent all the same', async () => {
    const cuts: AbortSignal[] = []
    const stop = new AbortController()
    const w = world({ 'files.picture': [PNG] }, [(_, init) => new Promise(() => void cuts.push(init!.signal!))])
    const pages = [w.near(), w.near(1, 9)]
    const stalled = Array.from({ length: PICTURES_AT_ONCE }, (__, i) => pages[i % 2]!.picture(`${i}.png`, stop.signal))
    await settled()
    void w.near(1, 10).picture('mine.png', never)
    await settled()
    expect(w.asked).toHaveLength(PICTURES_AT_ONCE)
    vi.useFakeTimers()
    stop.abort()
    for (const one of await Promise.all(stalled)) expect(one).toMatchObject({ error: { code: 'unavailable' } })
    await vi.advanceTimersByTimeAsync(5)
    expect(w.asked).toHaveLength(PICTURES_AT_ONCE + 1)
    // The daemon may not have heard of it yet. It does not wait for ever: the browser has few connections.
    expect(cuts.slice(0, -1).some((s) => s.aborted)).toBe(false)
    await vi.advanceTimersByTimeAsync(2000)
    expect([cuts.map((s) => s.aborted), w.pauses]).toEqual([[...stalled.map(() => true), false], []])
  })

  it('waits for its turn: fewer at once than the daemon has places for, over all pages of the window', async () => {
    const waiting: (() => void)[] = []
    const w = world({ 'files.picture': [() => new Promise((r) => waiting.push(() => r(PNG)))] }, [two])
    const stop = new AbortController()
    const pages = [w.near(), w.near(1, 9)]
    const all = Array.from({ length: PICTURES_AT_ONCE + 3 }, (_, i) => pages[i % 2]!.picture(`${i}.png`, i === PICTURES_AT_ONCE ? stop.signal : never))
    await settled()
    expect(PICTURES_AT_ONCE).toBeLessThan(8)
    expect(waiting).toHaveLength(PICTURES_AT_ONCE)
    // One that is given up in the line is never asked for.
    stop.abort()
    for (let n = 0; n < all.length - 1; n++) {
      waiting[n]!()
      await settled()
    }
    const got = await Promise.all(all)
    expect(got.filter((g) => 'bytes' in g)).toHaveLength(all.length - 1)
    expect(w.calls.map(([, p]) => (p as { path: string }).path)).not.toContain(`${PICTURES_AT_ONCE}.png`)
  })

  it('one page leaves a place to the others, however many it asks for', async () => {
    const w = world({ 'files.picture': [() => new Promise(() => {})] })
    const busyOne = w.near()
    for (let i = 0; i < 30; i++) void busyOne.picture(`${i}.png`, never)
    void w.near(1, 9).picture('mine.png', never)
    await settled()
    expect(PICTURES_OF_ONE).toBeLessThan(PICTURES_AT_ONCE)
    expect(w.calls.map(([, p]) => (p as { path: string }).path)).toContain('mine.png')
    expect(w.calls).toHaveLength(PICTURES_AT_ONCE)
  })

  it('a job that fails gives its place on', async () => {
    const line = new Line(1)
    await expect(line.run(never, () => Promise.reject(new Error('no')))).rejects.toThrow('no')
    expect(await line.run(never, async () => 1)).toBe(1)
  })
})

it('which files are there is asked at once, and again when the daemon says wait', async () => {
  const w = world({ 'files.beside': [busy(500), { there: [true, false] }] })
  expect(await w.near().hasFiles(['a', 'b'], never)).toEqual({ there: [true, false] })
  expect([w.calls[1], w.pauses]).toEqual([['files.beside', { ...at, paths: ['a', 'b'] }], [500]])
  expect(await world({ 'files.beside': [refused(undefined, 'refused')] }).near().hasFiles(['a'], never)).toEqual({ error: NOT_THERE })
})

it('which files are there is asked in as many messages as the daemon takes, whatever is in the paths', async () => {
  for (const sign of ['\u0001', '漢', 'a', '"']) {
    const paths = Array.from({ length: 200 }, (_, n) => `${n}`.padEnd(4096, sign))
    const sizes: number[] = []
    const w = world({ 'files.beside': [() => {
      const [, params] = w.calls.at(-1)! as [string, { paths: string[] }]
      sizes.push(new TextEncoder().encode(JSON.stringify(params)).length)
      return { there: params.paths.map((p) => parseInt(p) % 3 === 0) }
    }] })
    expect(await w.near().hasFiles(paths, never)).toEqual({ there: paths.map((_, n) => n % 3 === 0) })
    // The daemon's own limit, less what the call around it takes.
    expect(Math.max(...sizes), sign).toBeLessThan(1024 * 1024 + 60 * 1024)
    expect(w.calls.flatMap(([, p]) => (p as { paths: string[] }).paths)).toEqual(paths)
    expect(w.calls.length === 1, sign).toBe(sign === 'a')
  }
})

it('which files are there is not asked for ever of a daemon that stays busy, nor for a page that is gone', async () => {
  const w = world({ 'files.beside': [busy(9000)] })
  expect(await w.near().hasFiles(['a'], never)).toMatchObject({ error: { code: 'limited', reason: 'busy' } })
  // Never longer at a time than it takes to notice, and a minute in all.
  expect([Math.max(...w.pauses), w.pauses.reduce((a, b) => a + b, 0)]).toEqual([3000, 60_000])
  const gone = new AbortController()
  const left = world({ 'files.beside': [() => (gone.abort(), busy(1))] })
  expect(await left.near().hasFiles(['a'], gone.signal)).toMatchObject({ error: { code: 'unavailable' } })
  expect(left.calls).toHaveLength(1)
})

it('a page that asks all the time keeps no other page from its answer', async () => {
  const w = world({ 'files.beside': [() => new Promise(() => {})] })
  const busyOne = w.near()
  for (let i = 0; i < 10; i++) void busyOne.hasFiles([`${i}`], never)
  void w.near(1, 9).hasFiles(['mine'], never)
  await settled()
  expect(w.calls.map(([, p]) => (p as { paths: string[] }).paths[0])).toEqual(['0', '1', 'mine'])
})

describe('a link the person followed', () => {
  it('opens as the daemon says, also when its page is gone by then', async () => {
    const w = world({ 'files.follow': [{ kind: 'opened', opened }] })
    const gone = new AbortController()
    gone.abort()
    expect(await w.near().follow({ path: 'x.md', line: 4, split: true }, true, gone.signal)).toBeNull()
    expect([w.calls, w.did]).toEqual([[['files.follow', { ...at, path: 'x.md', line: 4, split: true }]], [[opened, 'p1']]])
  })

  it('to no file: core offers to make it by the daemon’s path, never the page’s, and opens it then', async () => {
    const w = world({ 'files.follow': [missing('docs/x.md'), { kind: 'opened', opened }], 'files.make': [{ path: 'docs/x.md' }] })
    const how = w.near().follow({ path: '../docs/x.md' }, true, never)
    await settled()
    expect(screen.getByRole('dialog', { name: 'There is no docs/x.md. Make it?' }).textContent).toContain('It is a new, empty file in lab.')
    expect(document.activeElement?.textContent, 'a key typed in the page as it appears says no').toBe('Cancel')
    await press('Make it')
    expect(await how).toBeNull()
    expect(w.calls.slice(1)).toEqual([['files.make', { ...at, path: '../docs/x.md', makes: 'docs/x.md' }], ['files.follow', { ...at, path: '/docs/x.md' }]])
    expect(w.did).toEqual([[opened, 'p1']])
  })

  it('the page hears one word when nothing is made: by the person’s no, or because it cannot be', async () => {
    const w = world({ 'files.follow': [missing('docs/x.md')] })
    const how = w.near().follow({ path: 'x.md' }, true, never)
    await settled()
    await press('Cancel')
    expect(await how).toEqual(NOT_THERE)
    expect([w.methods(), told()]).toEqual([['files.follow'], []])

    expect(await world({ 'files.follow': [missing()] }).near().follow({ path: '.env' }, true, never)).toEqual(NOT_THERE)
    await settled()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(told()).toEqual(['Nothing opened: “.env” is not there, or lab may not show it.'])
  })

  it('a yes to a new file opens nothing else: neither where the link leads by then, nor what has the name', async () => {
    for (const reason of ['stale', 'exists']) {
      const w = world({ 'files.follow': [missing('docs/x.md'), { kind: 'opened', opened }], 'files.make': [refused(reason)] })
      const how = w.near().follow({ path: 'x.md' }, true, never)
      await settled()
      await press('Make it')
      expect(await how, reason).toEqual(NOT_THERE)
      expect([w.methods(), w.did], reason).toEqual([['files.follow', 'files.make'], []])
      await settled()
      expect(told().at(-1)).toBe('docs/x.md was not made: WORDS-OF-THE-DAEMON')
    }
  })

  it('two paths that look alike are two questions', async () => {
    const titles = []
    for (const path of ['docs/a b.md', 'docs/a\u00a0b.md', 'docs/a\u2003b.md', `docs/e${'\u0301'.repeat(5)}.md`, `docs/e${'\u0301'.repeat(6)}.md`]) {
      const stop = new AbortController()
      void world({ 'files.follow': [missing(path)] }).near().follow({ path }, true, stop.signal)
      await settled()
      titles.push(screen.getByRole('dialog').querySelector('.named')!.textContent)
      act(() => stop.abort())
      await settled()
    }
    expect(titles[0]).toBe('There is no docs/a b.md. Make it?')
    expect(new Set(titles).size).toBe(titles.length)
  })

  it('one that cannot be made or opened tells the person why, and the page little', async () => {
    const w = world({ 'files.follow': [missing('docs/x.md')], 'files.make': [refused('denied', 'refused')] })
    const how = w.near().follow({ path: 'x.md' }, true, never)
    await settled()
    await press('Make it')
    expect(await how).toEqual(NOT_THERE)
    await settled()
    expect(told()).toEqual(['docs/x.md was not made: WORDS-OF-THE-DAEMON'])
    expect(await world({ 'files.follow': [refused('changed')] }).near().follow({ path: 'x.md' }, true, never)).toMatchObject({ code: 'unavailable' })
    await settled()
    expect(told()).toHaveLength(1)
  })

  it('Escape in a dialog over the question answers that one alone', async () => {
    const w = world({ 'files.follow': [missing('docs/x.md')] })
    void w.near().follow({ path: 'x.md' }, true, never)
    await settled()
    const question = screen.getByRole<HTMLDialogElement>('dialog', { name: 'There is no docs/x.md. Make it?' })
    const over = document.body.appendChild(document.createElement('dialog'))
    over.dispatchEvent(new Event('cancel'))
    // A file picker that is closed says the same, and its word goes up.
    over.appendChild(document.createElement('input')).dispatchEvent(new Event('cancel', { bubbles: true }))
    await settled()
    expect(question.open).toBe(true)
    question.dispatchEvent(new Event('cancel'))
    await settled()
    expect(question.isConnected).toBe(false)
  })

  it('the question goes with its page', async () => {
    const w = world({ 'files.follow': [missing('docs/x.md')] })
    const stop = new AbortController()
    const how = w.near().follow({ path: 'x.md' }, true, stop.signal)
    await settled()
    act(() => stop.abort())
    expect(await how).toEqual(NOT_THERE)
    await settled()
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('one that may not be the person’s is asked about, by the plugin and where it goes; their yes opens it, once', async () => {
    const w = world({ 'files.follow': [{ kind: 'opened', opened }] })
    const near = w.near()
    const first = near.follow({ path: 'x.md', line: 4 }, false, never)
    // The same one again, and one that is no address: nothing more to answer.
    const again = near.follow({ path: 'x.md', line: 4 }, false, never)
    expect(await near.follow({ path: 'file:///etc/passwd' }, false, never)).toMatchObject({ reason: 'notAllowed' })
    expect(w.doubts.map((d) => [d.by, d.about])).toEqual([[['dev.x', 'Notes'], { kind: 'follow', path: 'docs/x.md', web: false }]])
    expect(w.calls).toEqual([])
    w.doubts[0]!.answer(true)
    expect(await Promise.all([first, again])).toEqual([null, null])
    expect(w.did).toEqual([[opened, 'p1']])
    // What they read is what opens, wherever this file is by now.
    expect(w.calls).toEqual([['files.follow', { ...at, path: '/docs/x.md', line: 4 }]])

    const web = near.follow({ path: 'https://example.com/?a b' }, false, never)
    expect(w.doubts[1]!.about).toEqual({ kind: 'follow', path: 'https://example.com/?a%20b', web: true })
    w.doubts[1]!.answer(false)
    expect(await web).toMatchObject({ code: 'cancelled' })
    expect(w.did).toHaveLength(1)
  })

  it('is named from the project’s folder in the question, so two of one name in two folders are two questions', async () => {
    for (const [file, link, shown, asked] of [
      ['docs/a.md', 'notes.md', 'docs/notes.md', '/docs/notes.md'],
      ['docs/old/a.md', 'notes.md', 'docs/old/notes.md', '/docs/old/notes.md'],
      // As the page wrote it: the daemon alone says where that is, and that one shaped like a folder is no file to make.
      ['docs/old/a.md', './../notes.md', 'docs/old/./../notes.md', '/docs/old/./../notes.md'],
      ['docs/a.md', 'dir/', 'docs/dir/', '/docs/dir/'],
      ['docs/a.md', '/dir/.', 'dir/.', '/dir/.'],
      ['docs/a.md', '//else/x.md', 'else/x.md', '/else/x.md'],
      ['a.md', 'notes.md', 'notes.md', '/notes.md'],
      ['docs/a.md', '/notes.md', 'notes.md', '/notes.md'],
      // One that leaves the project leads nowhere, by the daemon's word.
      ['docs/a.md', '../../notes.md', 'docs/../../notes.md', '/docs/../../notes.md'],
      // Beside a file in a folder that was allowed.
      ['/else/where/a.md', 'notes.md', '/else/where/notes.md', 'notes.md'],
      ['/else/where/a.md', '/notes.md', 'notes.md', '/notes.md'],
    ] as const) {
      const w = world({ 'files.follow': [{ kind: 'opened', opened }] })
      w.model.files[3] = { ...FILE, path: file }
      const how = w.near().follow({ path: link }, false, never)
      expect(w.doubts[0]!.about, `${link} in ${file}`).toEqual({ kind: 'follow', path: shown, web: false })
      w.doubts[0]!.answer(true)
      expect(await how).toBeNull()
      expect(w.calls, `${link} in ${file}`).toEqual([['files.follow', { ...at, path: asked }]])
    }
  })

  it('opens what the person read, or nothing, when its page’s file was moved while they were asked', async () => {
    for (const [file, moved, opens] of [
      ['docs/a.md', 'other/a.md', ['/docs/notes.md']],
      ['/else/where/a.md', '/else/other/a.md', []],
    ] as const) {
      const w = world({ 'files.follow': [{ kind: 'opened', opened }] })
      w.model.files[3] = { ...FILE, path: file }
      const how = w.near().follow({ path: 'notes.md' }, false, never)
      w.model.files[3] = { ...FILE, path: moved }
      w.doubts[0]!.answer(true)
      const no = await how
      expect(w.calls.map(([, asked]) => (asked as { path: string }).path), file).toEqual(opens)
      if (opens.length === 0) expect(no).toMatchObject({ code: 'unavailable' })
    }
    await settled()
    expect(told()).toEqual(['Nothing opened: the file with the link was moved. Follow it again.'])
  })

  it('while the file is made nothing takes the question away, so nothing opens after the person left it', async () => {
    let made!: (is: unknown) => void
    const making = () => new Promise((done) => (made = done))
    const w = world({ 'files.follow': [missing('docs/x.md'), { kind: 'opened', opened }], 'files.make': [making] })
    const how = w.near().follow({ path: 'x.md' }, true, never)
    await settled()
    const question = screen.getByRole<HTMLDialogElement>('dialog')
    const escape = () => question.dispatchEvent(new Event('cancel', { cancelable: true }))
    await press('Make it')
    for (const name of ['Cancel', 'Close', 'Make it']) expect(screen.getByRole<HTMLButtonElement>('button', { name }).disabled, name).toBe(true)
    // The browser closes it by Escape and the backdrop only where these let it.
    expect([escape(), question.getAttribute('closedby')]).toEqual([false, 'none'])
    const down = new MouseEvent('pointerdown', { bubbles: true, clientX: -5, clientY: -5 })
    fireEvent(question, down)
    fireEvent.click(question, { clientX: -5, clientY: -5 })
    await settled()
    expect([question.open, w.did]).toEqual([true, []])
    made({ path: 'docs/x.md' })
    expect(await how).toBeNull()
    await settled()
    expect([question.isConnected, w.did]).toEqual([false, [[opened, 'p1']]])
  })

  it('a page that asks on and on is held: three in ten seconds, over all pages of its plugin', async () => {
    const w = world()
    for (const path of ['a.md', 'b.md', 'c.md']) void w.near().follow({ path }, false, never)
    expect(await w.near().follow({ path: 'd.md' }, false, never)).toMatchObject({ code: 'limited' })
    expect(w.doubts.filter((d) => d.by[0] === 'dev.x')).toHaveLength(3)
  })

  it('a web address goes to the Browser, and no other kind anywhere', async () => {
    const w = world()
    expect(await w.near().follow({ path: 'https://example.com/a b' }, true, never)).toBeNull()
    expect(await w.near().follow({ path: 'HTTP://example.com', split: true }, true, never)).toBeNull()
    for (const path of ['javascript:alert(1)', 'file:///etc/passwd', 'data:text/html,x', 'mailto:a@b.c', 'agentloft-app://x', 'https://', 'https://me:pw@example.com/']) {
      expect(await w.near().follow({ path }, true, never), path).toMatchObject({ code: 'refused', reason: 'notAllowed' })
    }
    expect([w.did, w.calls]).toEqual([[['https://example.com/a%20b', undefined], ['http://example.com/', 3]], []])
    expect(webAddress('docs/a:b.md')).toBeNull()
  })
})

const bytes = new Uint8Array([1, 2]).buffer
const add = (put: () => Response | Promise<Response>, signal = never, acted = true) => world({ 'files.addPicture': [{ token: 'u' }] }, [put]).near().addPicture('a.png', bytes, acted, signal)
const big = () => Response.json({ error: { code: 'refused', reason: 'tooBig', message: 'up to 20 MB' } }, { status: 413 })
const follow = () => world({ 'files.follow': [{ kind: 'opened', opened }] }).near().follow({ path: 'x.md' }, true, never)

describe('a picture the person pasted', () => {

  it('goes up by its token, by the last part of its name', async () => {
    const w = world({ 'files.addPicture': [{ token: 'u' }] }, [added])
    expect(await w.near().addPicture('../../.git\\hooks/a.png', bytes, true, never)).toEqual({ path: 'images/a (2).png' })
    expect([w.calls, w.asked]).toEqual([[['files.addPicture', { ...at, name: 'a.png', size: 2 }]], [['/u/u', bytes]]])
  })

  it('without an act of the person’s they are asked, one question at a time', async () => {
    const w = world({ 'files.addPicture': [{ token: 'u' }] }, [added])
    const both = [w.near().addPicture('a.png', bytes, false, never), w.near().addPicture('b.png', bytes, false, never)]
    await settled()
    const asks = screen.getAllByRole('dialog', { name: 'Notes wants to save a picture' })
    expect(asks).toHaveLength(1)
    expect(asks[0]!.textContent).toContain('It goes into the folder images beside a.md.')
    expect(w.calls).toEqual([])
    expect(document.activeElement?.textContent, 'a key pressed as it appears says no').toBe('Cancel')
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await settled()
    expect(await both[0]).toMatchObject({ error: { code: 'cancelled' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await settled()
    expect(w.calls, 'a click that was meant for something else').toEqual([])
    await press('Save')
    expect(await both[1]).toEqual({ path: 'images/a (2).png' })
    expect(w.calls).toHaveLength(1)
  })

  it('after a no the page asks no more by itself, until the person pastes one', async () => {
    const w = world({ 'files.addPicture': [{ token: 'u' }] }, [added])
    const near = w.near()
    const all = ['a', 'b', 'c'].map((n) => near.addPicture(n, bytes, false, never))
    await settled()
    await press('Cancel')
    for (const one of await Promise.all(all)) expect(one).toMatchObject({ error: { code: 'cancelled' } })
    expect(await near.addPicture('d.png', bytes, false, never)).toMatchObject({ error: { code: 'cancelled' } })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(await near.addPicture('e.png', bytes, true, never)).toHaveProperty('path')
    void near.addPicture('f.png', bytes, false, never)
    await settled()
    await press('Save')
    expect(w.calls).toHaveLength(2)
  })

  it('a question that the page takes back is a no too: it could come and go without end', async () => {
    const w = world({ 'files.addPicture': [{ token: 'u' }] }, [added])
    const near = w.near()
    const stop = new AbortController()
    const how = near.addPicture('a.png', bytes, false, stop.signal)
    await settled()
    act(() => stop.abort())
    expect(await how).toMatchObject({ error: { code: 'cancelled' } })
    await settled()
    expect(await near.addPicture('b.png', bytes, false, never)).toMatchObject({ error: { code: 'cancelled' } })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(await near.addPicture('c.png', bytes, true, never)).toHaveProperty('path')
  })

  it('one that came too late, or was too big, or whose page is gone', async () => {
    expect(await add(status(204))).toMatchObject({ error: { code: 'failed' } })
    await settled()
    expect(told()).toEqual(['The picture was not saved: the connection to agentloft ended, or the pane shows another file'])
    expect(await add(big)).toMatchObject({ error: { code: 'refused', reason: 'tooBig' } })
    await settled()
    expect(told()).toHaveLength(2)
    const gone = new AbortController()
    const cut = () => (gone.abort(), Promise.reject(new DOMException('gone', 'AbortError')))
    expect(await add(cut, gone.signal)).toMatchObject({ error: { code: 'unavailable' } })
    await settled()
    expect(told(), 'nobody is there to be told').toHaveLength(2)
  })

  it('waits for a busy daemon, and is never sent twice when no answer came', async () => {
    const w = world({ 'files.addPicture': [{ token: 'u' }, { token: 'v' }] }, [() => Response.json({ error: { code: 'limited', message: 'busy', retryMs: 1000 } }, { status: 429 }), added])
    expect(await w.near().addPicture('a.png', bytes, true, never)).toHaveProperty('path')
    expect([w.asked.map(([u]) => u), w.pauses]).toEqual([['/u/u', '/u/v'], [1000]])
    const lost = world({ 'files.addPicture': [{ token: 'u' }] }, [() => Promise.reject(new TypeError('cut'))])
    expect(await lost.near().addPicture('a.png', bytes, true, never)).toMatchObject({ error: { code: 'failed' } })
    expect(lost.asked).toHaveLength(1)
    await settled()
    expect(told()).toEqual(['The picture was not saved: agentloft did not answer. Look in the folder images beside the file'])
  })

  it('one that is none is refused with a reason for the page and the daemon’s words for the person', async () => {
    const w = world({ 'files.addPicture': [{ token: 'u' }] }, [() => Response.json({ error: { code: 'refused', reason: 'notPicture', message: 'only a PNG' } }, { status: 409 })])
    expect(await w.near().addPicture('a.png', bytes, true, never)).toMatchObject({ error: { code: 'refused', reason: 'notPicture' } })
    await settled()
    expect(told()).toEqual(['The picture was not saved: only a PNG'])
  })
})

describe('the person’s act', () => {
  const word = { isActive: false }
  beforeEach(() => {
    word.isActive = true
    Object.defineProperty(navigator, 'userActivation', { value: word, configurable: true })
    HTMLInputElement.prototype.showPicker = () => void (word.isActive = false)
  })
  afterEach(() => {
    system.opens = false
    Reflect.deleteProperty(navigator, 'userActivation')
    Reflect.deleteProperty(HTMLInputElement.prototype, 'showPicker')
  })

  it('an answer to a question of core’s is none in the page, which has the keys again by then', async () => {
    for (const name of ['Make it', 'Cancel']) {
      const w = world({ 'files.follow': [missing('docs/x.md'), { kind: 'opened', opened }], 'files.make': [{ path: 'docs/x.md' }] })
      const how = w.near().follow({ path: 'x.md' }, true, never)
      await settled()
      word.isActive = true
      await press(name)
      await how
      expect(word.isActive, name).toBe(false)
    }
    for (const name of ['Save', 'Cancel']) {
      const how = add(added, never, false)
      await settled()
      word.isActive = true
      await press(name)
      await how
      expect(word.isActive, name).toBe(false)
    }
  })

  it('a yes to a new file is the person’s act when it goes to the system’s app, whose bridge asks for one', async () => {
    system.opens = true
    const file = { kind: 'opened', opened: { kind: 'system', path: 'docs/x.pdf' } }
    const w = world({ 'files.follow': [missing('docs/x.pdf'), file], 'files.make': [{ path: 'docs/x.pdf' }] })
    /** As the app's preload asks at the call, and whether a page could have the keys then. */
    const met: unknown[] = []
    w.actions.showOpened = async () => void met.push(navigator.userActivation.isActive, document.querySelector('dialog')?.open)
    const how = w.near().follow({ path: 'x.pdf' }, true, never)
    await settled()
    word.isActive = true
    await press('Make it')
    expect([await how, met, word.isActive]).toEqual([null, [true, true], false])
    expect(screen.queryByRole('dialog')).toBeNull()

    // What the bridge has against it is told, and the question goes.
    w.actions.showOpened = () => Promise.reject(new Error('x.pdf could run something'))
    const refusal = world({ 'files.follow': [missing('docs/x.pdf'), file], 'files.make': [{ path: 'docs/x.pdf' }] })
    refusal.actions.showOpened = w.actions.showOpened
    const no = refusal.near().follow({ path: 'x.pdf' }, true, never)
    await settled()
    await press('Make it')
    expect(await no).toMatchObject({ code: 'failed' })
    await settled()
    expect(screen.getByText(/It did not open\. .*could run something/)).toBeTruthy()
    expect([word.isActive, screen.queryByRole('dialog')]).toEqual([false, null])
  })

  it('left for the system’s app, it is used up once the file went there; without one it was used up before', async () => {
    await follow()
    expect(word.isActive, 'whatever the person did since').toBe(true)
    system.opens = true
    await follow()
    expect(word.isActive).toBe(false)
    // Also by a link of a kind that is not opened: else the next click would count as this one.
    word.isActive = true
    expect(await world().near().follow({ path: 'mailto:me@example.com' }, true, never)).toMatchObject({ reason: 'notAllowed' })
    expect(word.isActive).toBe(false)
  })
})

it('what a page keeps is for its pane while that shows this file, and goes with it', () => {
  const w = world()
  w.near().keep({ mode: 'raw' })
  // As a page that is opened anew has it.
  expect(w.near().kept()).toEqual({ mode: 'raw' })
  expect([w.near(3).kept(), w.near(2, 4).kept()]).toEqual([undefined, undefined])
  w.model.files = { 3: { ...FILE, generation: 3 } }
  w.near(3).keep(null)
  // The last word of the page before comes late.
  w.near().keep({ mode: 'old' })
  expect([w.near(3).kept(), w.near().kept()]).toEqual([null, undefined])
  // Between two connections nothing is known of the panes, and the next page wants it.
  const { files } = w.model
  Object.assign(w.model, { files: undefined })
  for (const heard of w.views) heard()
  Object.assign(w.model, { files })
  expect(w.near(3).kept()).toBeNull()
  // Its pane is closed: it goes then, with no other page that keeps anything.
  w.model.files = {}
  for (const heard of w.views) heard()
  w.model.files = files
  expect(w.near(3).kept()).toBeUndefined()
  // Its last word comes when it is closed already.
  w.model.files = { 4: { ...FILE, generation: 1 } }
  w.near(3).keep(2)
  w.model.files = files
  expect([w.near(3).kept(), w.views.length]).toEqual([undefined, 1])
})
