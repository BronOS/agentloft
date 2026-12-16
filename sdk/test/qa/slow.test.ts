// A viewer that stops reading its socket: the pty and the other viewers keep going at full speed, the stalled one is
// resynced (a stderr line, then a fresh snapshot once it reads again), and a connection whose replies cannot be queued
// is closed with a reason rather than losing a reply. The outbox cap is lowered so the test fills it quickly.

import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { Client } from '../../src/client.ts'
import { decodeFrame, nextChunk, type Frame } from '../../src/frames.ts'
import { PROTOCOL_VERSION, type Launch } from '../../src/protocol.gen.ts'
import { SlowSocket } from './slow-socket.ts'
import { buildDaemon, sleep, startDaemon, until, type Daemon } from './daemon.ts'

let d: Daemon
const CAP = 256 * 1024
const FLOOD = 3_000_000 // `seq 1 3000000`: about 21 MB of output

before(async () => {
  buildDaemon()
  d = await startDaemon({ args: ['--outbox-cap-bytes', String(CAP)] })
}, { timeout: 600_000 })

after(() => d?.stop())

/** Opens a flood that waits for a go file, attaches a fast client, and times the flood as the fast client sees it. */
async function flood(owner: Client, withSlow: boolean) {
  const go = `${d.dir}/go-${withSlow}`
  const script = `while [ ! -e ${go} ]; do sleep 0.05; done; seq 1 ${FLOOD}; echo FLOOD-DONE; sleep 60`
  const launch: Launch = { kind: 'command', argv: ['/bin/sh', '-c', script] }
  const t = (await owner.call('terminal.open', { project: d.projects.p1, launch, cols: 80, rows: 24 })).terminal
  let tail = ''
  let last = -1
  let gaps = 0
  let snapshots = 0
  owner.onFrame((f) => {
    if (f.terminal !== t) return
    if (f.kind === 'snapshot') snapshots++
    else if (last >= 0 && f.chunk !== nextChunk(last)) gaps++
    last = f.chunk
    if (f.kind === 'output') tail = (tail + new TextDecoder().decode(f.bytes)).slice(-64)
  })
  await owner.call('terminal.attach', { terminal: t, cols: 80, rows: 24 })
  return {
    t,
    go,
    done: () => tail.includes('FLOOD-DONE'),
    stats: () => ({ gaps, snapshots }),
  }
}

async function start(go: string): Promise<number> {
  const { writeFileSync } = await import('node:fs')
  writeFileSync(go, '')
  return Date.now()
}

describe('a viewer that stops reading', { timeout: 120_000 }, () => {
  it('stalls neither the pty nor the other viewer, and is resynced with a snapshot when it reads again', async () => {
    const owner = await Client.connect(d.url, d.tokens.owner)
    // Baseline: the flood with one viewer.
    const base = await flood(owner, false)
    const t0 = await start(base.go)
    await until('baseline flood', base.done, 60_000)
    const baseline = Date.now() - t0

    // The same flood with a second viewer that stops reading right after its attach answer.
    const run = await flood(owner, true)
    const slow = await SlowSocket.open(d.url)
    slow.send(JSON.stringify({ type: 'hello', token: d.tokens.reader, protocol: PROTOCOL_VERSION }))
    await until('welcome', () => slow.messages.length > 0)
    const welcome = JSON.parse((slow.messages[0] as { text: string }).text) as { connection: number }
    slow.send(JSON.stringify({ type: 'request', id: 1, method: 'terminal.attach', params: { terminal: run.t, cols: 80, rows: 24 } }))
    await until('attach answer', () => slow.messages.some((m) => m.kind === 'text' && m.text.includes('"id":1')))
    slow.pause()
    const t1 = await start(run.go)
    await until('flood with a stalled viewer', run.done, 60_000)
    const stalled = Date.now() - t1
    console.log(`flood of ${FLOOD} lines: ${baseline} ms alone, ${stalled} ms beside a stalled viewer`)
    assert.deepEqual(run.stats(), { gaps: 0, snapshots: 1 }, 'the fast viewer missed nothing')
    assert.ok(stalled < Math.max(2 * baseline, baseline + 1000), `flood took ${stalled} ms, ${baseline} ms alone`)
    const line = new RegExp(`^resync terminal=${run.t} connection=${welcome.connection} reason=(full|lagged)$`)
    await until('the resync line', () => d.stderr.some((l) => line.test(l)))

    // Reading again: after what was queued, one snapshot, then contiguous output to the end.
    slow.resume()
    await sleep(1500)
    const frames: Frame[] = slow.messages.flatMap((m) => (m.kind === 'binary' ? [decodeFrame(m.bytes)] : []))
    const kinds = frames.map((f) => f.kind)
    const resync = kinds.indexOf('snapshot', 1)
    assert.ok(resync > 0, `a fresh snapshot after the first: ${kinds.length} frames`)
    for (let i = resync + 1; i < frames.length; i++) {
      assert.equal(frames[i]!.kind, 'output', `frame ${i}`)
      assert.equal(frames[i]!.chunk, nextChunk(frames[i - 1]!.chunk), `contiguous after the resync, frame ${i}`)
    }
    const text = new TextDecoder().decode(frames.at(-1)!.kind === 'snapshot' ? frames.at(-1)!.bytes : new Uint8Array())
    void text
    slow.destroy()
    await owner.call('terminal.close', { terminal: base.t })
    await owner.call('terminal.close', { terminal: run.t })
    owner.close()
  })

  // A client that stops reading while its replies pile up past the cap and the text headroom.
  async function overflow(): Promise<{ slow: SlowSocket; ended: Promise<void>; N: number }> {
    const slow = await SlowSocket.open(d.url)
    const ended = new Promise<void>((r) => slow.socket.once('close', () => r()))
    slow.send(JSON.stringify({ type: 'hello', token: d.tokens.owner, protocol: PROTOCOL_VERSION }))
    await until('welcome', () => slow.messages.length > 0)
    slow.pause()
    const N = 200_000
    for (let i = 1; i <= N; i++) slow.send(JSON.stringify({ type: 'request', id: i, method: 'system.ping', params: {} }))
    await sleep(3000)
    slow.resume()
    return { slow, ended, N }
  }

  it('closes a connection whose replies cannot be queued, never skipping one', async () => {
    const { slow, ended, N } = await overflow()
    const closed = await Promise.race([ended.then(() => true), sleep(20_000).then(() => false)])
    assert.ok(closed, 'the connection is closed')
    const ids = slow.messages
      .flatMap((m) => (m.kind === 'text' ? [JSON.parse(m.text) as { id?: number }] : []))
      .flatMap((m) => (typeof m.id === 'number' ? [m.id] : []))
    assert.deepEqual(ids, ids.map((_, i) => i + 1), 'replies in order, none skipped')
    assert.ok(ids.length < N, `closed before all ${N} replies (got ${ids.length})`)
    await until('the daemon says why', () => d.stderr.some((l) => /outbox full/.test(l)))
    slow.destroy()
  })

  // Seen on the first verify run: the daemon logged 1008 `outbox full`, but the close frame never reached the client,
  // which saw the TCP connection end (an abnormal close), with no reason.
  it('tells the client why: close 1008 "outbox full"', async () => {
    const { slow, ended } = await overflow()
    await Promise.race([ended, sleep(20_000)])
    const close = slow.messages.find((m) => m.kind === 'close') as { code: number; reason: string } | undefined
    assert.deepEqual(close && [close.code, close.reason], [1008, 'outbox full'])
    slow.destroy()
  })
})
