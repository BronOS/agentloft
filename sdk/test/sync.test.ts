// The client's state rule (ADR 0019) against a scripted server, which can send events in orders the daemon allows
// but a test against it cannot force: before the `state.sync` response, at or below the snapshot's seq, with a gap.

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer, type IncomingMessage } from 'node:http'
import type { AddressInfo, Socket } from 'node:net'

import { Client, ProtocolError } from '../src/client.ts'
import { PROTOCOL_VERSION, type StateSnapshot } from '../src/protocol.gen.ts'

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

/** One unmasked server text frame. */
function text(value: unknown): Uint8Array {
  const payload = new TextEncoder().encode(JSON.stringify(value))
  assert.ok(payload.length < 65536)
  const head = payload.length < 126 ? [0x81, payload.length] : [0x81, 126, payload.length >> 8, payload.length & 0xff]
  return new Uint8Array([...head, ...payload])
}

/** The client's text frames, unmasked and parsed, as they arrive. */
function onText(socket: Socket, each: (msg: { type: string; id?: number; method?: string }) => void): void {
  let buf = new Uint8Array(0)
  socket.on('data', (chunk: Uint8Array) => {
    buf = new Uint8Array([...buf, ...chunk])
    for (;;) {
      if (buf.length < 2) return
      let len = buf[1]! & 0x7f
      let at = 2
      if (len === 126) {
        if (buf.length < 4) return
        len = (buf[2]! << 8) | buf[3]!
        at = 4
      }
      if (buf.length < at + 4 + len) return
      const mask = buf.subarray(at, at + 4)
      const payload = buf.slice(at + 4, at + 4 + len).map((b, i) => b ^ mask[i % 4]!)
      const opcode = buf[0]! & 0x0f
      buf = buf.slice(at + 4 + len)
      if (opcode === 1) each(JSON.parse(new TextDecoder().decode(payload)))
      if (opcode === 8) socket.end()
    }
  })
}

function snapshot(seq: number): StateSnapshot {
  return {
    seq,
    me: { kind: 'owner', device: 'local', trusted: true },
    projects: [],
    tabs: [],
    layouts: [],
    settings: null,
    access: null,
    recent: [],
    plugins: [],
    views: [],
    pages: [],
    rooms: [],
    files: [],
    actions: [],
  }
}

const event = (topic: string, seq: number, data: unknown = {}) => ({ type: 'event', topic, seq, data })

/** A server that welcomes, then answers a request (`state.sync` in most tests) with `script`: the frames to send, the
 * response among them. */
async function serve(script: (id: number) => unknown[]): Promise<{ url: string; stop: () => void }> {
  const server = createServer()
  server.on('upgrade', (req: IncomingMessage, socket: Socket) => {
    const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}${GUID}`).digest('base64')
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    )
    onText(socket, (msg) => {
      if (msg.type === 'hello') {
        const welcome = { type: 'welcome', protocol: PROTOCOL_VERSION, principal: snapshot(0).me, connection: 1, client: '' }
        socket.write(text(welcome))
      } else if (msg.type === 'request') {
        for (const frame of script(msg.id!)) socket.write(text(frame))
      }
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  return { url: `ws://127.0.0.1:${port}`, stop: () => server.close() }
}

/** Waits until the client has handled what is in flight: frames, the held events' release. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 100))

describe('the client state rule', { timeout: 10_000 }, () => {
  it('drops stale events and resyncs on a gap', async () => {
    const { url, stop } = await serve((id) => [
      { type: 'response', id, result: snapshot(2) },
      event('layout.changed', 1),
      event('layout.changed', 2),
      event('layout.changed', 3),
      event('terminal.changed', 5),
    ])
    const client = await Client.connect(url, 'owner')
    const seen: number[] = []
    let resyncs = 0
    client.on('layout.changed', (_, seq) => seen.push(seq))
    client.on('terminal.changed', (_, seq) => seen.push(seq))
    client.onResync(() => resyncs++)
    await client.sync()
    await settle()
    assert.deepEqual(seen, [3, 5], 'at or below the mark: already in the snapshot')
    assert.equal(resyncs, 1, 'seq 4 never came: one resync')
    client.close()
    stop()
  })

  it('keeps an event that arrives before the snapshot with a seq above it, and applies it after', async () => {
    const { url, stop } = await serve((id) => [
      event('layout.changed', 1),
      event('layout.changed', 2),
      event('layout.changed', 3),
      { type: 'response', id, result: snapshot(2) },
      event('project.changed', 4),
    ])
    const client = await Client.connect(url, 'owner')
    const log: string[] = []
    client.on('layout.changed', (_, seq) => log.push(`tabs ${seq}`))
    client.on('project.changed', (_, seq) => log.push(`project ${seq}`))
    const s = await client.sync()
    log.push(`applied ${s.seq}`)
    await settle()
    assert.deepEqual(log, ['applied 2', 'tabs 3', 'project 4'])
    client.close()
    stop()
  })

  it('delivers terminal.size and frame.event at or below the mark', async () => {
    const { url, stop } = await serve((id) => [
      event('terminal.size', 1, { terminal: 1, cols: 80, rows: 24, owner: null }),
      { type: 'response', id, result: snapshot(2) },
      event('frame.event', 2, { terminal: 1, what: { kind: 'pressed', button: 'ok' } }),
    ])
    const client = await Client.connect(url, 'owner')
    const log: string[] = []
    let resyncs = 0
    client.onResync(() => resyncs++)
    client.on('terminal.size', (_, seq) => log.push(`size ${seq}`))
    client.on('frame.event', (_, seq) => log.push(`frame ${seq}`))
    await client.sync()
    await settle()
    assert.deepEqual(log, ['size 1', 'frame 2'], 'not covered by the snapshot: always delivered')
    assert.equal(resyncs, 0)
    client.close()
    stop()
  })

  it('a refusal says which', async () => {
    const refusal = { kind: 'full', cap: 8 } as const
    const { url, stop } = await serve((id) => [
      { type: 'error', id, error: { code: 'failed', message: 'at most 8', refusal } },
    ])
    const client = await Client.connect(url, 'owner')
    const item = { kind: 'terminal', terminal: 1 } as const
    const moved = client.call('layout.move', { project: 'p1', item, to: { kind: 'tab' } })
    await assert.rejects(moved, (e: unknown) => {
      assert.ok(e instanceof ProtocolError)
      assert.equal(e.code, 'failed')
      assert.deepEqual(e.refusal, refusal)
      return true
    })
    client.close()
    stop()
  })
})
