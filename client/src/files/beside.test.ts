// What a page reaches beside its file, as the window has it done: what the daemon is asked, what the person is asked and told,
// and what the page hears.

import { ConnectionClosed, ProtocolError } from '@agentloft/sdk/client.ts'
import type { FilesOpened } from '@agentloft/sdk/protocol.gen.ts'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { createElement } from 'react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Call } from '../main/actions.ts'
import { Toasts } from '../ui/toast.tsx'
import { Line, nearFile, PICTURES_AT_ONCE, PICTURES_OF_ONE, webAddress } from './beside.ts'

let before = 0
beforeEach(() => {
  render(createElement(Toasts))
  before = document.querySelectorAll('.al-toast').length
})
afterEach(() => {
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
  fireEvent.click(screen.getByRole('button', { name }))
  await settled()
}

/** `answers`: of each method, in turn; the last one repeats. `served`: of `/d/` and `/u/`, the same way. */
function world(answers: Partial<Record<string, unknown[]>> = {}, served: (() => Response | Promise<Response>)[] = []) {
  const calls: [string, unknown][] = []
  const asked: [string, unknown][] = []
  const did: unknown[] = []
  const pauses: number[] = []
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
  }
  const actions = {
    showOpened: async (what: FilesOpened, project: string) => void did.push([what, project]),
    openAddress: async (...a: [string, number?]) => void did.push(a),
  }
  const fetch = (async (url: unknown, init?: RequestInit) => {
    asked.push([String(url), init?.body])
    return turn(served, asked.length - 1)!()
  }) as typeof globalThis.fetch
  const near = (generation = 2, id = 3) => nearFile({ id, generation }, { session, actions, fetch, pause: async (ms) => void pauses.push(ms) })
  return { calls, asked, did, pauses, model, near, methods: () => calls.map(([m]) => m) }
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
    expect(await w.near().follow({ path: 'x.md', line: 4, split: true }, gone.signal)).toBeNull()
    expect([w.calls, w.did]).toEqual([[['files.follow', { ...at, path: 'x.md', line: 4, split: true }]], [[opened, 'p1']]])
  })

  it('to no file: core offers to make it by the daemon’s path, never the page’s, and opens it then', async () => {
    const w = world({ 'files.follow': [missing('docs/x.md'), { kind: 'opened', opened }], 'files.make': [{ path: 'docs/x.md' }] })
    const how = w.near().follow({ path: '../docs/x.md' }, never)
    await settled()
    expect(screen.getByRole('dialog', { name: 'There is no docs/x.md. Make it?' }).textContent).toContain('It is a new, empty file in lab.')
    expect(document.activeElement?.textContent).toBe('Make it')
    await press('Make it')
    expect(await how).toBeNull()
    expect(w.calls.slice(1)).toEqual([['files.make', { ...at, path: '../docs/x.md', makes: 'docs/x.md' }], ['files.follow', { ...at, path: '../docs/x.md' }]])
    expect(w.did).toEqual([[opened, 'p1']])
  })

  it('the page hears one word when nothing is made: by the person’s no, or because it cannot be', async () => {
    const w = world({ 'files.follow': [missing('docs/x.md')] })
    const how = w.near().follow({ path: 'x.md' }, never)
    await settled()
    await press('Cancel')
    expect(await how).toEqual(NOT_THERE)
    expect([w.methods(), told()]).toEqual([['files.follow'], []])

    expect(await world({ 'files.follow': [missing()] }).near().follow({ path: '.env' }, never)).toEqual(NOT_THERE)
    await settled()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(told()).toEqual(['Nothing opened: “.env” is not there, or lab may not show it.'])
  })

  it('a yes to one path makes no other: the person is asked anew', async () => {
    const w = world({ 'files.follow': [missing('docs/x.md'), missing('other/x.md')], 'files.make': [refused('stale')] })
    const how = w.near().follow({ path: 'x.md' }, never)
    await settled()
    await press('Make it')
    expect(screen.getByRole('dialog', { name: 'There is no other/x.md. Make it?' })).toBeTruthy()
    await press('Cancel')
    expect(await how).toEqual(NOT_THERE)
    expect(w.methods()).toEqual(['files.follow', 'files.make', 'files.follow'])
  })

  it('one that cannot be made or opened tells the person why, and the page little', async () => {
    const w = world({ 'files.follow': [missing('docs/x.md')], 'files.make': [refused('denied', 'refused')] })
    const how = w.near().follow({ path: 'x.md' }, never)
    await settled()
    await press('Make it')
    expect(await how).toEqual(NOT_THERE)
    await settled()
    expect(told()).toEqual(['docs/x.md was not made: WORDS-OF-THE-DAEMON'])
    expect(await world({ 'files.follow': [refused('changed')] }).near().follow({ path: 'x.md' }, never)).toMatchObject({ code: 'unavailable' })
    await settled()
    expect(told()).toHaveLength(1)
  })

  it('the question goes with its page', async () => {
    const w = world({ 'files.follow': [missing('docs/x.md')] })
    const stop = new AbortController()
    const how = w.near().follow({ path: 'x.md' }, stop.signal)
    await settled()
    act(() => stop.abort())
    expect(await how).toEqual(NOT_THERE)
    await settled()
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('a web address goes to the Browser, and no other kind anywhere', async () => {
    const w = world()
    expect(await w.near().follow({ path: 'https://example.com/a b' }, never)).toBeNull()
    expect(await w.near().follow({ path: 'HTTP://example.com', split: true }, never)).toBeNull()
    for (const path of ['javascript:alert(1)', 'file:///etc/passwd', 'data:text/html,x', 'mailto:a@b.c', 'agentloft-app://x', 'https://', 'https://me:pw@example.com/']) {
      expect(await w.near().follow({ path }, never), path).toMatchObject({ code: 'refused', reason: 'notAllowed' })
    }
    expect([w.did, w.calls]).toEqual([[['https://example.com/a%20b', undefined], ['http://example.com/', 3]], []])
    expect(webAddress('docs/a:b.md')).toBeNull()
  })
})

describe('a picture the person pasted', () => {
  const bytes = new Uint8Array([1, 2]).buffer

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
  // Its pane is closed: the next value kept sweeps it out.
  w.model.files = { 4: { ...FILE, generation: 1 } }
  w.near(1, 4).keep(1)
  w.near(3).keep(2)
  expect([w.near(3).kept(), w.near(1, 4).kept()]).toEqual([undefined, 1])
})
