import type { Frame } from '@agentloft/sdk/client.ts'
import type { Methods } from '@agentloft/sdk/protocol.gen.ts'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LiveClient } from '../session/session.ts'
import { VisibleTerminal } from './visible.ts'

type Call = { method: keyof Methods; params: unknown }

const attached = (method: keyof Methods): Promise<unknown> =>
  Promise.resolve(method === 'terminal.attach' ? { cols: 80, rows: 24, chunk: 0, owner: null } : {})

export function fakeClient(connection = 7) {
  const calls: Call[] = []
  const frames = new Set<(f: Frame) => void>()
  const events = new Map<string, Set<(d: unknown) => void>>()
  let answer: (method: keyof Methods, params: unknown) => Promise<unknown> = attached
  const client = {
    connection,
    call: (method: keyof Methods, params: unknown) => {
      calls.push({ method, params })
      return answer(method, params)
    },
    onFrame: (h: (f: Frame) => void) => {
      frames.add(h)
      return () => frames.delete(h)
    },
    on: (topic: string, h: (d: unknown) => void) => {
      let s = events.get(topic)
      if (!s) events.set(topic, (s = new Set()))
      s.add(h)
      return () => s.delete(h)
    },
  } as unknown as LiveClient
  return {
    client,
    calls,
    frame: (f: Frame) => frames.forEach((h) => h(f)),
    emit: (topic: string, d: unknown) => events.get(topic)?.forEach((h) => h(d)),
    answerWith: (fn: typeof answer) => (answer = fn),
    attaches: () => calls.filter((c) => c.method === 'terminal.attach').map((c) => (c.params as { terminal: number }).terminal),
    detaches: () => calls.filter((c) => c.method === 'terminal.detach').map((c) => (c.params as { terminal: number }).terminal),
  }
}

function sink() {
  return { snapshot: vi.fn(), output: vi.fn(), size: vi.fn(), exit: vi.fn(), trouble: vi.fn(), clear: vi.fn() }
}

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

describe('only the visible terminal is attached', () => {
  it('switching 10 tabs quickly attaches once, and detaches the one shown before', async () => {
    const f = fakeClient()
    const v = new VisibleTerminal({ sink: sink(), viewport: () => ({ cols: 100, rows: 30 }) })
    v.setClient(f.client)
    v.show({ terminal: 1, run: 1 })
    expect(f.attaches()).toEqual([1])
    for (let t = 2; t <= 11; t++) {
      v.show({ terminal: t, run: 1 })
      await vi.advanceTimersByTimeAsync(40)
    }
    expect(f.attaches()).toEqual([1])
    await vi.advanceTimersByTimeAsync(150)
    expect(f.attaches()).toEqual([1, 11])
    expect(f.detaches()).toEqual([1])
    expect(f.calls.find((c) => c.method === 'terminal.attach' && (c.params as { terminal: number }).terminal === 11)?.params).toEqual({
      terminal: 11,
      cols: 100,
      rows: 30,
    })
  })

  it('a new run of the same tab attaches again without detaching', async () => {
    const f = fakeClient()
    const v = new VisibleTerminal({ sink: sink(), viewport: () => ({ cols: 80, rows: 24 }) })
    v.setClient(f.client)
    v.show({ terminal: 4, run: 1 })
    v.show({ terminal: 4, run: 2 })
    await vi.advanceTimersByTimeAsync(200)
    expect(f.attaches()).toEqual([4, 4])
    expect(f.detaches()).toEqual([])
  })

  it('a dormant tab detaches the shown one and attaches nothing', async () => {
    const f = fakeClient()
    const v = new VisibleTerminal({ sink: sink(), viewport: () => ({ cols: 80, rows: 24 }) })
    v.setClient(f.client)
    v.show({ terminal: 4, run: 1 })
    v.show(null)
    await vi.advanceTimersByTimeAsync(200)
    expect(f.attaches()).toEqual([4])
    expect(f.detaches()).toEqual([4])
  })

  it('a new connection attaches the shown terminal again', () => {
    const a = fakeClient(1)
    const b = fakeClient(2)
    const v = new VisibleTerminal({ sink: sink(), viewport: () => ({ cols: 80, rows: 24 }) })
    v.setClient(a.client)
    v.show({ terminal: 3, run: 1 })
    v.setClient(null)
    v.setClient(b.client)
    expect(a.attaches()).toEqual([3])
    expect(b.attaches()).toEqual([3])
    expect(a.detaches()).toEqual([])
  })

  it('limited: waits the time the daemon names, then retries once', async () => {
    const { ProtocolError } = await import('@agentloft/sdk/client.ts')
    const f = fakeClient()
    let n = 0
    f.answerWith((m) =>
      m === 'terminal.attach' && n++ === 0
        ? Promise.reject(new ProtocolError('limited', 'slow down', 400))
        : Promise.resolve({ cols: 80, rows: 24, chunk: 0, owner: null }),
    )
    const s = sink()
    const v = new VisibleTerminal({ sink: s, viewport: () => ({ cols: 80, rows: 24 }) })
    v.setClient(f.client)
    v.show({ terminal: 5, run: 1 })
    await vi.advanceTimersByTimeAsync(399)
    expect(f.attaches()).toEqual([5])
    await vi.advanceTimersByTimeAsync(2)
    expect(f.attaches()).toEqual([5, 5])
    await vi.advanceTimersByTimeAsync(0)
    expect(s.size).toHaveBeenCalledWith(80, 24, null)
  })

  it('frames of a terminal no longer shown are not drawn; a chunk gap attaches again', async () => {
    const f = fakeClient()
    const s = sink()
    const v = new VisibleTerminal({ sink: s, viewport: () => ({ cols: 80, rows: 24 }) })
    v.setClient(f.client)
    v.show({ terminal: 1, run: 1 })
    await vi.advanceTimersByTimeAsync(0)
    const bytes = new Uint8Array([65])
    f.frame({ kind: 'snapshot', terminal: 1, chunk: 10, cols: 80, rows: 24, bytes })
    f.frame({ kind: 'output', terminal: 1, chunk: 11, bytes })
    f.frame({ kind: 'output', terminal: 1, chunk: 13, bytes }) // 12 lost
    await vi.advanceTimersByTimeAsync(0)
    expect(s.output).toHaveBeenCalledTimes(1)
    expect(f.attaches()).toEqual([1, 1])
    v.show({ terminal: 2, run: 1 })
    await vi.advanceTimersByTimeAsync(200)
    f.frame({ kind: 'output', terminal: 1, chunk: 14, bytes })
    expect(s.output).toHaveBeenCalledTimes(1)
  })
})
