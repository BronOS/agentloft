// A local echo standing in for the daemon, so the keyboard and latency work can run before the daemon has
// terminals. It behaves like a tty in cooked mode running `cat`, closely enough for typing: printable input is
// echoed, Enter echoes CR LF and then the line, Backspace erases, and control keys echo as ^X. Size ownership
// follows the daemon's rule: only input or Fit takes the size; a reported viewport never does.

import type { Frame, Size, Transport } from './transport.ts'

const encoder = new TextEncoder()

export class EchoStub implements Transport {
  readonly connection = 1
  readonly label = 'echo stub'
  readonly closed = new Promise<void>(() => {})
  #chunk = 0
  #line = ''
  #size: Size = { cols: 80, rows: 24, owner: null }
  #viewport = { cols: 80, rows: 24 }
  #frame: (frame: Frame) => void = () => {}
  #sizeHandler: (size: Size) => void = () => {}

  async start(viewport: { cols: number; rows: number }): Promise<{ terminal: number; size: Size }> {
    this.#viewport = viewport
    this.#size = { ...viewport, owner: null }
    return { terminal: 1, size: this.#size }
  }

  input(data: string): void {
    this.#takeSize()
    let out = ''
    for (const ch of data) {
      if (ch === '\r') {
        out += `\r\n${this.#line}\r\n`
        this.#line = ''
      } else if (ch === '\x7f') {
        if (this.#line.length > 0) {
          this.#line = this.#line.slice(0, -1)
          out += '\b \b'
        }
      } else if (ch === '\x03' || ch === '\x1a' || ch === '\x04') {
        out += `^${String.fromCharCode(ch.charCodeAt(0) + 64)}\r\n`
        this.#line = ''
      } else if (ch >= ' ') {
        this.#line += ch
        out += ch
      }
    }
    if (out) this.#emit(out)
  }

  viewport(cols: number, rows: number): void {
    this.#viewport = { cols, rows }
    if (this.#size.owner === this.connection) this.#resize()
  }

  async fit(): Promise<{ cols: number; rows: number }> {
    this.#takeSize()
    return { cols: this.#size.cols, rows: this.#size.rows }
  }

  onFrame(handler: (frame: Frame) => void): void {
    this.#frame = handler
  }

  onSize(handler: (size: Size) => void): void {
    this.#sizeHandler = handler
  }

  onExit(): void {}

  #takeSize(): void {
    const tookIt = this.#size.owner !== this.connection
    this.#size = { ...this.#size, owner: this.connection }
    if (!this.#resize() && tookIt) this.#sizeHandler(this.#size)
  }

  /** Resizes to the viewport; true when the size changed (and the event went out). */
  #resize(): boolean {
    const { cols, rows } = this.#viewport
    if (cols === this.#size.cols && rows === this.#size.rows) return false
    this.#size = { cols, rows, owner: this.#size.owner }
    this.#sizeHandler(this.#size)
    return true
  }

  // A message-channel task, like a socket message: the echo never lands inside the keydown that caused it, and
  // (unlike setTimeout) it is not clamped or aligned by the browser's timer throttling.
  #channel = new MessageChannel()
  #queue: Uint8Array[] = []
  #emit(text: string): void {
    this.#queue.push(encoder.encode(text))
    this.#channel.port1.onmessage = () => {
      const bytes = this.#queue.shift()
      if (bytes) this.#frame({ kind: 'output', chunk: ++this.#chunk, bytes })
    }
    this.#channel.port2.postMessage(null)
  }

  /** Stops the stub's message channel (tests; the page never closes it). */
  close(): void {
    this.#channel.port1.close()
  }
}
