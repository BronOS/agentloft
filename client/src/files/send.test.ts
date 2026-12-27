// The way of an upload's pieces: what the daemon has is where the next one begins, whatever became of an answer.

import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ProtocolError } from '@agentloft/sdk/client.ts'
import type { LiveClient } from '../session/session.ts'
import { sendAll, type Job } from './send.ts'

type Answer = { status: number; body?: unknown } | 'cut'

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
  const sent = await d.go(['a'.repeat(MB + 5), 'bb', ''], undefined, (n) => heard.push(n))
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
  const sent = await soon(d.go([text]))
  expect(sent.get(0)).toEqual({ path: 'to/T0' })
  expect(d.has.get('T0')).toBe(text)
})

it('it waits when the daemon is busy, and gives up when nothing answers for a while', async () => {
  const busy = { status: 429, body: { error: { code: 'limited', message: 'busy', retryMs: 1000 } } }
  const d = daemon({ 0: () => busy, 1: () => busy })
  expect((await soon(d.go(['x']))).get(0)).toEqual({ path: 'to/T0' })
  const gone = daemon(Object.fromEntries(Array.from({ length: 20 }, (_, n) => [n, () => 'cut' as const])))
  await expect(soon(gone.go(['x']))).rejects.toThrow('agentloft does not answer')
  expect(gone.seen).toHaveLength(7)
})

it('what ends the upload ends all of it; what is wrong with one file is that file’s alone', async () => {
  const full = { status: 507, body: { error: { code: 'failed', message: 'the disk is nearly full', reason: 'noSpace' } } }
  const d = daemon({ 0: () => full })
  await expect(d.go(['x', 'y', 'z'])).rejects.toThrow('the disk is nearly full')
  await expect(daemon({ 0: () => ({ status: 204 }) }).go(['x'])).rejects.toThrow('the upload ended')
  const one = daemon({ 0: () => ({ status: 409, body: { error: { code: 'failed', message: 'its folder was moved', reason: 'moved' } } }) })
  expect([...(await one.go(['x', 'y']))].toSorted()).toEqual([[0, { why: 'its folder was moved' }], [1, { path: 'to/T1' }]])
  const over = daemon()
  over.client.call = (async () => {
    throw new ProtocolError('failed', 'the upload ended', undefined, undefined, 'ended')
  }) as never
  await expect(over.go(['x'])).rejects.toThrow('the upload ended')
})

it('a file that cannot be read any more says so', async () => {
  const d = daemon({ 0: () => 'cut' })
  vi.spyOn(Blob.prototype, 'arrayBuffer').mockRejectedValue(new DOMException('gone', 'NotReadableError'))
  expect((await d.go(['x'])).get(0)).toEqual({ why: 'it cannot be read any more' })
  vi.restoreAllMocks()
})

it('a cancel stops it between two pieces, and nothing more is asked for', async () => {
  const ac = new AbortController()
  const d = daemon()
  const sent = await d.go(['x'.repeat(3 * MB), 'y', 'z'], ac.signal, () => ac.abort())
  expect([...sent.values()].length).toBeLessThan(3)
  const { length } = d.seen
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r))
  expect(d.seen).toHaveLength(length)
})
