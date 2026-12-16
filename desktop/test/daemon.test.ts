import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DaemonTransport, STORED_TERMINAL, type DaemonClient } from '../src/daemon.ts'
import type { Config } from '../src/config.ts'
import type { Frame } from '../src/transport.ts'

const config: Config = { url: 'ws://x', token: 't', project: 'p', argv: ['cat'], renderer: null, testDir: null, selftest: null }
const bytes = (s: string) => new TextEncoder().encode(s)

type Call = { method: string; params: any }
function fake(opts: { refuseAttach?: number; failAttaches?: number; goneAfterStart?: boolean } = {}) {
  let started = false
  let failures = 0
  const calls: Call[] = []
  let frame: (f: any) => void = () => {}
  const events = new Map<string, ((d: any) => void)[]>()
  let nextTerminal = 40
  const client = {
    connection: 7,
    closed: new Promise(() => {}),
    async call(method: string, params: any) {
      calls.push({ method, params })
      if (method === 'terminal.open') return { terminal: ++nextTerminal }
      if (method === 'terminal.attach') {
        if (params.terminal === opts.refuseAttach || (opts.goneAfterStart && started && params.terminal === 41))
          throw Object.assign(new Error('refused: no such terminal'), { code: 'refused' })
        started = true
        if (calls.filter((c) => c.method === 'terminal.attach').length > 1 && failures < (opts.failAttaches ?? 0)) {
          failures++
          throw new Error('failed: busy')
        }
        return { cols: 100, rows: 30, chunk: 5, owner: null }
      }
      if (method === 'terminal.fit') return { cols: 1, rows: 1 }
      return {}
    },
    onFrame(h: (f: any) => void) {
      frame = h
      return () => {}
    },
    on(topic: string, h: (d: any) => void) {
      events.set(topic, [...(events.get(topic) ?? []), h])
      return () => {}
    },
  } as unknown as DaemonClient
  const store = new Map<string, string>()
  const storage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  }
  return { client, calls, store, storage, frame: (f: any) => frame(f), event: (t: string, d: any) => events.get(t)?.forEach((h) => h(d)) }
}

test('with no stored terminal it opens one with the argv and viewport, stores it, and attaches', async () => {
  const f = fake()
  const t = new DaemonTransport(f.client, config, f.storage)
  const started = await t.start({ cols: 90, rows: 20 })
  assert.deepEqual(f.calls.map((c) => c.method), ['terminal.open', 'terminal.attach'])
  assert.deepEqual(f.calls[0]!.params, { project: 'p', launch: { kind: 'command', argv: ['cat'] }, cols: 90, rows: 20 })
  assert.deepEqual(f.calls[1]!.params, { terminal: 41, cols: 90, rows: 20 })
  assert.equal(f.store.get(STORED_TERMINAL), '41')
  assert.deepEqual(started, { terminal: 41, size: { cols: 100, rows: 30, owner: null } })
})

test('after a reload it attaches to the stored terminal and opens nothing', async () => {
  const f = fake()
  f.store.set(STORED_TERMINAL, '12')
  await new DaemonTransport(f.client, config, f.storage).start({ cols: 80, rows: 24 })
  assert.deepEqual(f.calls.map((c) => [c.method, c.params.terminal]), [['terminal.attach', 12]])
})

test('a stored terminal that cannot be attached is replaced by a new one', async () => {
  const f = fake({ refuseAttach: 12 })
  f.store.set(STORED_TERMINAL, '12')
  const started = await new DaemonTransport(f.client, config, f.storage).start({ cols: 80, rows: 24 })
  assert.deepEqual(f.calls.map((c) => c.method), ['terminal.attach', 'terminal.open', 'terminal.attach'])
  assert.equal(started.terminal, 41)
  assert.equal(f.store.get(STORED_TERMINAL), '41')
})

test('frames: snapshot first, output in order; other terminals and early output ignored; a gap resyncs', async () => {
  const f = fake()
  const t = new DaemonTransport(f.client, config, f.storage)
  const got: Frame[] = []
  t.onFrame((fr) => got.push(fr))
  await t.start({ cols: 80, rows: 24 })
  f.frame({ kind: 'output', terminal: 41, chunk: 4, bytes: bytes('early') })
  f.frame({ kind: 'snapshot', terminal: 41, chunk: 5, cols: 100, rows: 30, bytes: bytes('snap') })
  f.frame({ kind: 'output', terminal: 99, chunk: 6, bytes: bytes('other') })
  f.frame({ kind: 'output', terminal: 41, chunk: 6, bytes: bytes('a') })
  f.frame({ kind: 'output', terminal: 41, chunk: 8, bytes: bytes('gap') })
  f.frame({ kind: 'output', terminal: 41, chunk: 9, bytes: bytes('after gap') })
  assert.deepEqual(got.map((g) => [g.kind, g.chunk]), [['snapshot', 5], ['output', 6]])
  await new Promise((r) => setTimeout(r, 0))
  assert.deepEqual(f.calls.at(-1), { method: 'terminal.attach', params: { terminal: 41, cols: 80, rows: 24 } })
})

test('chunk numbers wrap at 2^32', async () => {
  const f = fake()
  const t = new DaemonTransport(f.client, config, f.storage)
  const got: number[] = []
  t.onFrame((fr) => got.push(fr.chunk))
  await t.start({ cols: 80, rows: 24 })
  f.frame({ kind: 'snapshot', terminal: 41, chunk: 2 ** 32 - 1, cols: 80, rows: 24, bytes: bytes('') })
  f.frame({ kind: 'output', terminal: 41, chunk: 0, bytes: bytes('x') })
  assert.deepEqual(got, [2 ** 32 - 1, 0])
})

test('input, viewport and fit name the terminal; size and exit events are filtered to it', async () => {
  const f = fake()
  const t = new DaemonTransport(f.client, config, f.storage)
  const sizes: unknown[] = []
  const exits: unknown[] = []
  t.onSize((s) => sizes.push(s))
  t.onExit((c) => exits.push(c))
  await t.start({ cols: 80, rows: 24 })
  t.input('ls\r')
  t.viewport(120, 40)
  await t.fit()
  assert.deepEqual(f.calls.slice(2), [
    { method: 'terminal.input', params: { terminal: 41, data: 'ls\r' } },
    { method: 'terminal.viewport', params: { terminal: 41, cols: 120, rows: 40 } },
    { method: 'terminal.fit', params: { terminal: 41 } },
  ])
  f.event('terminal.size', { terminal: 99, cols: 1, rows: 1, owner: 7 })
  f.event('terminal.size', { terminal: 41, cols: 120, rows: 40, owner: 7 })
  f.event('terminal.exit', { terminal: 41, code: 0 })
  assert.deepEqual(sizes, [{ cols: 120, rows: 40, owner: 7 }])
  assert.deepEqual(exits, [0])
})

test('after the terminal exits, a reload opens a new one instead of reattaching', async () => {
  const f = fake()
  await new DaemonTransport(f.client, config, f.storage).start({ cols: 80, rows: 24 })
  assert.equal(f.store.get(STORED_TERMINAL), '41')
  f.event('terminal.exit', { terminal: 99, code: 0 })
  assert.equal(f.store.get(STORED_TERMINAL), '41', "another terminal's exit changes nothing")
  f.event('terminal.exit', { terminal: 41, code: 0 })
  assert.equal(f.store.get(STORED_TERMINAL), undefined)
})

test('a failed resync is retried and said, then cleared once it works', async () => {
  const f = fake({ failAttaches: 2 })
  const t = new DaemonTransport(f.client, config, f.storage, { retryMs: 5 })
  const trouble: (string | null)[] = []
  const got: string[] = []
  t.onTrouble((m) => trouble.push(m))
  t.onFrame((fr) => got.push(`${fr.kind} ${fr.chunk}`))
  await t.start({ cols: 80, rows: 24 })
  f.frame({ kind: 'snapshot', terminal: 41, chunk: 5, cols: 80, rows: 24, bytes: bytes('') })
  f.frame({ kind: 'output', terminal: 41, chunk: 9, bytes: bytes('gap') })
  await new Promise((r) => setTimeout(r, 60))
  assert.equal(f.calls.filter((c) => c.method === 'terminal.attach').length, 4, 'the first attach, two failures, one success')
  assert.deepEqual(trouble.map((m) => m && m.slice(0, 31)), ['resync failed (attempt 1): fail', 'resync failed (attempt 2): fail', null])
  f.frame({ kind: 'snapshot', terminal: 41, chunk: 20, cols: 80, rows: 24, bytes: bytes('') })
  f.frame({ kind: 'output', terminal: 41, chunk: 21, bytes: bytes('x') })
  assert.deepEqual(got, ['snapshot 5', 'snapshot 20', 'output 21'])
})

test('a resync of a terminal that is gone opens a new one instead of retrying forever', async () => {
  const f = fake({ goneAfterStart: true })
  const t = new DaemonTransport(f.client, config, f.storage, { retryMs: 5 })
  const trouble: (string | null)[] = []
  const got: string[] = []
  t.onTrouble((m) => trouble.push(m))
  t.onFrame((fr) => got.push(`${fr.kind} ${fr.chunk}`))
  await t.start({ cols: 80, rows: 24 })
  f.frame({ kind: 'snapshot', terminal: 41, chunk: 5, cols: 80, rows: 24, bytes: bytes('') })
  f.frame({ kind: 'output', terminal: 41, chunk: 9, bytes: bytes('gap') })
  await new Promise((r) => setTimeout(r, 40))
  assert.deepEqual(
    f.calls.map((c) => `${c.method} ${c.params.terminal ?? ''}`.trim()),
    ['terminal.open', 'terminal.attach 41', 'terminal.attach 41', 'terminal.open', 'terminal.attach 42'],
  )
  assert.equal(f.store.get(STORED_TERMINAL), '42')
  assert.deepEqual(trouble.map((m) => m?.slice(0, 20) ?? null), ['terminal 41 is gone ', null])
  f.frame({ kind: 'output', terminal: 41, chunk: 10, bytes: bytes('old') })
  f.frame({ kind: 'snapshot', terminal: 42, chunk: 0, cols: 80, rows: 24, bytes: bytes('') })
  assert.deepEqual(got, ['snapshot 5', 'snapshot 0'], 'only the new terminal is shown')
})
