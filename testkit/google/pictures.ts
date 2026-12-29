// The web servers that the pictures of a mail are on, played on this machine: what was asked of them is the test. `at` is the one a
// test daemon may reach under a public name (`netNames` and `netAllow`); `inside` stands for something on the person's own network,
// which nobody may be led to, and answers everything with a good picture.

import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { deflateSync } from 'node:zlib'

const table = Array.from({ length: 256 }, (_, n) => {
  let c = n
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  return c >>> 0
})
const crc = (b: Buffer) => (b.reduce((c, x) => table[(c ^ x) & 255]! ^ (c >>> 8), 0xffffffff) ^ 0xffffffff) >>> 0

/** A PNG of this size, from one colour above to another below. */
export function png(width: number, height: number, from = [31, 77, 58], to = [94, 158, 116]): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data])
    const [size, sum] = [Buffer.alloc(4), Buffer.alloc(4)]
    size.writeUInt32BE(data.length)
    sum.writeUInt32BE(crc(body))
    return Buffer.concat([size, body, sum])
  }
  const head = Buffer.alloc(13)
  head.writeUInt32BE(width, 0)
  head.writeUInt32BE(height, 4)
  head.set([8, 2, 0, 0, 0], 8)
  const rows = Array.from({ length: height }, (_, y) => {
    const row = Buffer.alloc(1 + width * 3)
    for (let x = 0; x < width; x++) for (let c = 0; c < 3; c++) row[1 + x * 3 + c] = Math.round(from[c]! + ((to[c]! - from[c]!) * y) / height)
    return row
  })
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', head), chunk('IDAT', deflateSync(Buffer.concat(rows))), chunk('IEND', Buffer.alloc(0))])
}

export class PictureServers {
  /** The name `at` has in the mails. */
  static readonly HOST = 'pictures.harbor-store.example'
  /** The paths asked of `at`, with the headers they came with. */
  readonly asked: { path: string; headers: Record<string, unknown> }[] = []
  /** The paths asked of `inside`: none, ever. */
  readonly insideAsked: string[] = []
  #at: Server
  #inside: Server

  constructor() {
    this.#at = createServer((req, res) => {
      const path = req.url ?? '/'
      this.asked.push({ path, headers: { ...req.headers } })
      const size = /(\d+)x(\d+)/.exec(path)
      if (path.startsWith('/inside')) res.writeHead(302, { location: `http://${this.#where(this.#inside)}/x.png` }).end()
      else if (path.startsWith('/local')) res.writeHead(302, { location: 'http://192.168.1.1/x.png' }).end()
      else if (path.startsWith('/svg')) res.writeHead(200, { 'content-type': 'image/png' }).end('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')
      else if (path.startsWith('/huge')) res.writeHead(200, { 'content-type': 'image/png' }).end(Buffer.concat([png(9, 9), Buffer.alloc(6 * 1024 * 1024)]))
      else if (size) res.writeHead(200, { 'content-type': 'image/png' }).end(png(Number(size[1]), Number(size[2])))
      else res.writeHead(404).end()
    })
    this.#inside = createServer((req, res) => {
      this.insideAsked.push(req.url ?? '/')
      res.writeHead(200, { 'content-type': 'image/png' }).end(png(40, 40))
    })
  }

  async start(): Promise<this> {
    for (const s of [this.#at, this.#inside]) await new Promise<void>((go) => s.listen(0, '127.0.0.1', go))
    return this
  }

  stop() {
    for (const s of [this.#at, this.#inside]) {
      s.close()
      s.closeAllConnections()
    }
  }

  #where = (s: Server) => `127.0.0.1:${(s.address() as AddressInfo).port}`
  get at(): string {
    return this.#where(this.#at)
  }
  get inside(): string {
    return this.#where(this.#inside)
  }
}
