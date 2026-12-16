// The client against a scripted server: a binary frame it cannot decode closes the connection, and `closed`
// resolves. A minimal WebSocket server written here, so the server can send what the daemon never would.

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer, type IncomingMessage } from 'node:http'
import type { AddressInfo, Socket } from 'node:net'

import { BAD_FRAME, Client } from '../src/client.ts'
import { PROTOCOL_VERSION, type ServerMessage } from '../src/protocol.gen.ts'

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

/** One unmasked server frame with a short payload. */
function frame(opcode: number, payload: Uint8Array): Uint8Array {
  assert.ok(payload.length < 126)
  return new Uint8Array([0x80 | opcode, payload.length, ...payload])
}

/** The client's frames, unmasked, as they arrive. */
function frames(socket: Socket, each: (opcode: number, payload: Uint8Array) => void): void {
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
      each(buf[0]! & 0x0f, payload)
      buf = buf.slice(at + 4 + len)
    }
  })
}

describe('the client on a bad frame', { timeout: 10_000 }, () => {
  it('closes the connection with BAD_FRAME, and closed resolves', async () => {
    let serverSawClose: number | undefined
    const server = createServer()
    server.on('upgrade', (req: IncomingMessage, socket: Socket) => {
      const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}${GUID}`).digest('base64')
      socket.write(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
      )
      frames(socket, (opcode, payload) => {
        if (opcode === 1) {
          // The hello: welcome, then a binary frame too short to be a frame.
          const welcome: ServerMessage = {
            type: 'welcome',
            protocol: PROTOCOL_VERSION,
            principal: { kind: 'owner', device: 'local', trusted: true },
            connection: 7,
            client: '',
          }
          socket.write(frame(1, new TextEncoder().encode(JSON.stringify(welcome))))
          socket.write(frame(2, new Uint8Array([0, 1, 2])))
        } else if (opcode === 8) {
          serverSawClose = (payload[0]! << 8) | payload[1]!
          socket.end(frame(8, payload))
        }
      })
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    try {
      const { port } = server.address() as AddressInfo
      const client = await Client.connect(`ws://127.0.0.1:${port}`, 'any')
      assert.equal(client.connection, 7)
      assert.deepEqual(await client.closed, { code: BAD_FRAME, reason: 'bad frame' })
      assert.equal(serverSawClose, BAD_FRAME)
      // A call after the close is refused at once rather than waiting forever for an answer.
      const late = new Promise((_, reject) => setTimeout(() => reject(new Error('the call never settled')), 2000).unref())
      await assert.rejects(Promise.race([client.call('state.sync', {}), late]), /connection closed/)
    } finally {
      server.closeAllConnections()
      server.close()
    }
  })
})
