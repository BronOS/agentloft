// The way of an upload's pieces: what the daemon has is where the next one begins, whatever became of an answer.

import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ProtocolError } from '@agentloft/sdk/client.ts'
import type { LiveClient } from '../session/session.ts'
import { sendAll, type Job } from './send.ts'

type Answer = { status: number; body?: unknown } | 'cut' | 'hang'

/** A daemon that takes pieces; `odd` answers one instead of it, by its number. */
function daemon(odd: Record<number, (has: string) => Answer | null> = {}) {
  const has = new Map<string, string>()
  const seen: string[] = []
  let n = 0
  const sizes = new Map<string, number>()
  vi.stubGlobal('fetch', async (url: string, init: { body: Blob; signal: AbortSignal }) => {
    const [, token, at] = /^\/u\/(\w+)\?at=(\d+)$/.exec(url)!
    const text = await init.body.text()
    init.signal.throwIfAborted()
    seen.push(`${token}@${at}+${text.length}`)
    const got = has.get(token!) ?? ''
    const instead = odd[n++]?.(token!)
    if (instead === 'cut') throw new TypeError('Load failed')
    if (instead === 'hang') return new Promise((_, no) => init.signal.addEventListener('abort', () => no(init.signal.reason as Error)))
    if (instead) return new Response(instead.body === undefined ? null : JSON.stringify(instead.body), { status: instead.status })
    if (Number(at) !== got.length) return new Response(JSON.stringify({ error: { code: 'failed', message: 'x', reason: 'offset' }, received: got.length }), { status: 409 })
    has.set(token!, got + text)
    const received = got.length + text.length
    return new Response(JSON.stringify({ received, ...(received === sizes.get(token!) ? { path: `to/${token}` } : {}) }), { status: 200 })
  })
  const calls: unknown[] = []
  const client = {
    call: async (method: string, params: { file: number; replace: boolean }) => {
      calls.push([method, params])
      return { token: `T${params.file}` }
    },
  } as unknown as LiveClient
  const go = (texts: string[], signal = new AbortController().signal, heard: (n: number) => void = () => {}) => {
    const jobs: Job[] = texts.map((t, index) => (sizes.set(`T${index}`, t.length), { index, file: new File([t], `f${index}`), replace: index === 1 }))
    return sendAll(client, 7, jobs, signal, heard)
  }
  return { go, has, seen, calls, client }
}

beforeEach(() => void vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }))
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

/** The waits pass at once. */
async function soon<T>(sending: Promise<T>): Promise<T> {
  const at = { over: false }
  const end = () => void (at.over = true)
  sending.then(end, end)
  while (!at.over) {
    await new Promise((r) => setImmediate(r))
    vi.advanceTimersByTime(1000)
  }
  return sending
}

const MB = 1 << 20

it('each file goes in pieces of its own, two files at once, an empty one too', async () => {
  const d = daemon()
  const heard: number[] = []
  const { sent, over } = await d.go(['a'.repeat(MB + 5), 'bb', ''], undefined, (n) => heard.push(n))
  expect(over).toBeNull()
  expect([...sent].toSorted()).toEqual([[0, { path: 'to/T0' }], [1, { path: 'to/T1' }], [2, { path: 'to/T2' }]])
  expect(d.has.get('T0')).toHaveLength(MB + 5)
  expect(d.seen.filter((s) => s.startsWith('T0'))).toEqual([`T0@0+${MB}`, `T0@${MB}+5`])
  expect(d.seen).toContain('T2@0+0')
  expect(d.calls[1]).toEqual(['files.uploadFile', { upload: 7, file: 1, replace: true }])
  expect(heard.at(-1)).toBe(MB + 7)
})

it('a piece that is cut off, or whose answer is, goes on from what the daemon has', async () => {
  const d = daemon({ 0: () => 'cut', 2: (t) => (d.has.set(t, 'x'.repeat(2 * MB)), 'cut') })
  const text = 'x'.repeat(2 * MB + 9)
  // The first is sent again, smaller; the second arrived and its answer did not.
  const { sent } = await soon(d.go([text]))
  expect(sent.get(0)).toEqual({ path: 'to/T0' })
  expect(d.has.get('T0')).toBe(text)
})

const always = (answer: Answer, n = 200) => Object.fromEntries(Array.from({ length: n }, (_, at) => [at, () => answer]))

it('it waits for a minute while the daemon has no place, which is no failure, and gives up sooner when nothing answers', async () => {
  const busy = { status: 429, body: { error: { code: 'limited', message: 'busy', retryMs: 1000 } } }
  // Far more often than a broken request is tried, and one of those in between.
  const d = daemon({ ...always(busy, 50), 20: () => 'cut' })
  expect((await soon(d.go(['x']))).sent.get(0)).toEqual({ path: 'to/T0' })
  const full = daemon(always(busy))
  expect((await soon(full.go(['x']))).over).toMatchObject({ message: 'busy' })
  expect(full.seen).toHaveLength(61)
  const gone = daemon(always('cut'))
  expect((await soon(gone.go(['x']))).over).toMatchObject({ message: 'agentloft does not answer' })
  expect(gone.seen).toHaveLength(7)
})

it('a piece that takes too long is given up, and goes again smaller', async () => {
  const d = daemon({ 0: () => 'hang', 1: () => 'hang' })
  const { sent } = await soon(d.go(['x'.repeat(MB)]))
  expect(sent.get(0)).toEqual({ path: 'to/T0' })
  expect(d.seen.slice(0, 3)).toEqual([`T0@0+${MB}`, `T0@0+${MB / 2}`, `T0@0+${MB / 4}`])
})

it('small files wait for no big one, and their tokens come ahead', async () => {
  const d = daemon()
  const big = 'x'.repeat(2 * MB)
  const { sent } = await d.go([big, big, big, ...Array.from({ length: 40 }, () => 'y')])
  expect(sent.size).toBe(43)
  // The third big one is the last that begins to wait, and the small ones are done or well on their way by then.
  const third = d.seen.findIndex((s) => s.startsWith('T2@'))
  expect(d.seen.slice(0, third).filter((s) => s.endsWith('+1')).length).toBeGreaterThan(2)
  expect(new Set(d.calls.map((c) => JSON.stringify(c))).size, 'one token for each').toBe(43)
  expect(d.calls).toHaveLength(43)
})

it('a file whose token is refused is the only one that fails, and the next goes on', async () => {
  const d = daemon()
  const ask = d.client.call as unknown as (m: string, p: { file: number }) => Promise<unknown>
  d.client.call = (async (m: string, p: { file: number }) => {
    if (p.file % 3 === 1) throw new ProtocolError('failed', 'not this one')
    return ask(m, p)
  }) as never
  const { sent, over } = await d.go(Array.from({ length: 12 }, () => 'y'))
  expect(over).toBeNull()
  expect([...sent].filter(([, s]) => 'why' in s).map(([n]) => n).toSorted((a, b) => a - b)).toEqual([1, 4, 7, 10])
})

it('a token that waited too long is asked for again', async () => {
  const at = vi.spyOn(performance, 'now')
  let now = 0
  at.mockImplementation(() => (now += 20_000))
  const d = daemon()
  const { sent } = await d.go(['a', 'b', 'c', 'd', 'e', 'f'])
  expect([...sent.values()].every((s) => 'path' in s)).toBe(true)
  expect(d.calls.length).toBeGreaterThan(6)
  at.mockRestore()
})

it('what ends the upload ends all of it; what is wrong with one file is that file’s alone', async () => {
  const full = { status: 507, body: { error: { code: 'failed', message: 'the disk is nearly full', reason: 'noSpace' } } }
  const d = daemon({ 2: () => full })
  const { sent, over } = await d.go(['x', 'y', 'z', 'zz'])
  expect(over).toMatchObject({ message: 'the disk is nearly full' })
  expect([sent.get(0), sent.get(1), sent.has(2)], 'what is up already is said').toEqual([{ path: 'to/T0' }, { path: 'to/T1' }, false])
  expect((await daemon({ 0: () => ({ status: 204 }) }).go(['x'])).over).toMatchObject({ message: 'the upload ended' })
  const one = daemon({ 0: () => ({ status: 409, body: { error: { code: 'failed', message: 'its folder was moved', reason: 'moved' } } }) })
  expect([...(await one.go(['x', 'y'])).sent].toSorted()).toEqual([[0, { why: 'its folder was moved' }], [1, { path: 'to/T1' }]])
  const ended = daemon()
  ended.client.call = (async () => {
    throw new ProtocolError('failed', 'the upload ended', undefined, undefined, 'ended')
  }) as never
  expect((await ended.go(['x'])).over).toMatchObject({ reason: 'ended' })
})

it('a file that cannot be read any more says so', async () => {
  const d = daemon({ 0: () => 'cut' })
  vi.spyOn(Blob.prototype, 'arrayBuffer').mockRejectedValue(new DOMException('gone', 'NotReadableError'))
  expect((await d.go(['x'])).sent.get(0)).toEqual({ why: 'it cannot be read any more' })
  vi.restoreAllMocks()
})

it('a cancel stops it between two pieces, and nothing more is asked for', async () => {
  const ac = new AbortController()
  const d = daemon()
  const { sent } = await d.go(['x'.repeat(3 * MB), 'y', 'z'], ac.signal, () => ac.abort())
  expect([...sent.values()].length).toBeLessThan(3)
  const { length } = d.seen
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r))
  expect(d.seen).toHaveLength(length)
})
