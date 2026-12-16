// A WebSocket client over a bare TCP socket that can stop reading (`pause`), which the platform WebSocket cannot:
// a viewer whose kernel buffers fill, as a stalled browser tab's do. Only what the checks need: text and binary
// frames, the close frame, no extensions.

import { randomBytes } from 'node:crypto'
import { connect, type Socket } from 'node:net'

export type WsMessage =
  | { kind: 'text'; text: string }
  | { kind: 'binary'; bytes: Uint8Array }
  | { kind: 'close'; code: number; reason: string }

export class SlowSocket {
  readonly messages: WsMessage[] = []
  readonly socket: Socket
  bytesRead = 0
  #buf = Buffer.alloc(0)
  #upgraded = false

  private constructor(socket: Socket) {
    this.socket = socket
  }

  static open(url: string): Promise<SlowSocket> {
    const u = new URL(url)
    return new Promise((resolve, reject) => {
      const socket = connect(Number(u.port), u.hostname)
      const s = new SlowSocket(socket)
      socket.once('error', reject)
      socket.once('connect', () => {
        const key = randomBytes(16).toString('base64')
        socket.write(
          `GET ${u.pathname} HTTP/1.1\r\nHost: ${u.host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
            `Sec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
        )
      })
      socket.on('data', (chunk: Buffer) => {
        s.bytesRead += chunk.length
        s.#buf = Buffer.concat([s.#buf, chunk])
        if (!s.#upgraded) {
          const end = s.#buf.indexOf('\r\n\r\n')
          if (end < 0) return
          if (!s.#buf.subarray(0, end).toString().startsWith('HTTP/1.1 101')) reject(new Error('no upgrade'))
          s.#buf = s.#buf.subarray(end + 4)
          s.#upgraded = true
          resolve(s)
        }
        s.#parse()
      })
    })
  }

  #parse(): void {
    for (;;) {
      const b = this.#buf
      if (b.length < 2) return
      const opcode = b[0]! & 0x0f
      let len = b[1]! & 0x7f
      let at = 2
      if (len === 126) {
        if (b.length < 4) return
        len = b.readUInt16BE(2)
        at = 4
      } else if (len === 127) {
        if (b.length < 10) return
        len = Number(b.readBigUInt64BE(2))
        at = 10
      }
      if (b.length < at + len) return
      const payload = b.subarray(at, at + len)
      this.#buf = b.subarray(at + len)
      if (opcode === 1) this.messages.push({ kind: 'text', text: payload.toString('utf8') })
      else if (opcode === 2) this.messages.push({ kind: 'binary', bytes: new Uint8Array(payload) })
      else if (opcode === 8) {
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005
        this.messages.push({ kind: 'close', code, reason: payload.subarray(2).toString('utf8') })
      }
    }
  }

  /** Sends one masked text frame, as a client must. */
  send(text: string): void {
    const payload = Buffer.from(text)
    const mask = randomBytes(4)
    const len = payload.length
    const head =
      len < 126
        ? Buffer.from([0x81, 0x80 | len])
        : len < 65536
          ? Buffer.from([0x81, 0x80 | 126, len >> 8, len & 0xff])
          : (() => {
              const h = Buffer.alloc(10)
              h[0] = 0x81
              h[1] = 0x80 | 127
              h.writeBigUInt64BE(BigInt(len), 2)
              return h
            })()
    const masked = Buffer.alloc(len)
    for (let i = 0; i < len; i++) masked[i] = payload[i]! ^ mask[i % 4]!
    this.socket.write(Buffer.concat([head, mask, masked]))
  }

  pause(): void {
    this.socket.pause()
  }

  resume(): void {
    this.socket.resume()
  }

  destroy(): void {
    this.socket.destroy()
  }
}
