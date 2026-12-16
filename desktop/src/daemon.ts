// The daemon transport, over the sdk client. The window's terminal id is kept in `sessionStorage`: a terminal
// outlives its connections, so a reload attaches to the same terminal again and redraws from its snapshot; a new
// terminal is opened only when there is none or the stored one cannot be attached.

import type { Client, Frame as SdkFrame } from '@agentloft/sdk/client.ts'
import type { Config } from './config.ts'
import type { Frame, Size, Transport } from './transport.ts'

/** The part of the sdk client this uses (the page passes the real one; tests a fake). */
export type DaemonClient = Pick<Client, 'connection' | 'closed' | 'call' | 'onFrame' | 'on'>

/** Where the window keeps its terminal id across reloads. */
export const STORED_TERMINAL = 'agentloft.terminal'

export class DaemonTransport implements Transport {
  readonly label = 'daemon'
  readonly closed: Promise<void>
  readonly #client: DaemonClient
  readonly #config: Config
  readonly #storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>
  readonly #retryMs: number
  #trouble: (message: string | null) => void = () => {}
  #resyncs = 0
  #terminal: number | null = null
  /** The last chunk drawn; null until the snapshot after an attach arrives (output before it is dropped). */
  #lastChunk: number | null = null
  #viewport = { cols: 80, rows: 24 }
  #frame: (frame: Frame) => void = () => {}

  constructor(
    client: DaemonClient,
    config: Config,
    storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> = sessionStorage,
    opts: { retryMs?: number } = {},
  ) {
    if (!config.project) throw new Error('AGENTLOFT_PROJECT is needed to open a terminal')
    this.#client = client
    this.#config = config
    this.#storage = storage
    this.#retryMs = opts.retryMs ?? 1000
    // A terminal that exited is not reattached after a reload: the next load opens a new one.
    client.on('terminal.exit', (d) => {
      if (d.terminal === this.#terminal) this.#storage.removeItem(STORED_TERMINAL)
    })
    this.closed = client.closed.then(() => {})
    client.onFrame((f) => this.#onFrame(f))
  }

  get connection(): number {
    return this.#client.connection
  }

  async start(viewport: { cols: number; rows: number }): Promise<{ terminal: number; size: Size }> {
    this.#viewport = viewport
    const stored = Number(this.#storage.getItem(STORED_TERMINAL))
    if (Number.isInteger(stored) && stored > 0) {
      try {
        return await this.#attach(stored)
      } catch (e) {
        console.warn(`terminal ${stored} cannot be attached, opening a new one:`, e)
      }
    }
    return this.#open()
  }

  async #open(): Promise<{ terminal: number; size: Size }> {
    const { terminal } = await this.#client.call('terminal.open', {
      project: this.#config.project!,
      launch: this.#config.argv ? { kind: 'command', argv: this.#config.argv } : { kind: 'shell' },
      cols: this.#viewport.cols,
      rows: this.#viewport.rows,
    })
    this.#storage.setItem(STORED_TERMINAL, String(terminal))
    return this.#attach(terminal)
  }

  async #attach(terminal: number): Promise<{ terminal: number; size: Size }> {
    this.#terminal = terminal // set before the call: the snapshot frame follows the response
    this.#lastChunk = null
    const r = await this.#client.call('terminal.attach', { terminal, ...this.#viewport })
    return { terminal, size: { cols: r.cols, rows: r.rows, owner: r.owner } }
  }

  input(data: string): void {
    const terminal = this.#terminal
    if (terminal === null) return
    this.#client.call('terminal.input', { terminal, data }).catch((e: unknown) => console.error('input', e))
  }

  viewport(cols: number, rows: number): void {
    this.#viewport = { cols, rows }
    const terminal = this.#terminal
    if (terminal === null) return
    this.#client.call('terminal.viewport', { terminal, cols, rows }).catch((e: unknown) => console.error('viewport', e))
  }

  fit(): Promise<{ cols: number; rows: number }> {
    if (this.#terminal === null) return Promise.reject(new Error('no terminal yet'))
    return this.#client.call('terminal.fit', { terminal: this.#terminal })
  }

  onFrame(handler: (frame: Frame) => void): void {
    this.#frame = handler
  }

  onSize(handler: (size: Size) => void): void {
    this.#client.on('terminal.size', (d) => {
      if (d.terminal === this.#terminal) handler({ cols: d.cols, rows: d.rows, owner: d.owner })
    })
  }

  /** Called with a message while the terminal cannot be shown (a resync keeps failing), and with null once it can. */
  onTrouble(handler: (message: string | null) => void): void {
    this.#trouble = handler
  }

  onExit(handler: (code: number | null) => void): void {
    this.#client.on('terminal.exit', (d) => {
      if (d.terminal === this.#terminal) handler(d.code)
    })
  }

  /** Attaches again for a fresh snapshot; a failed attach is retried, and said, until one works or the connection
   * ends (which reloads the page). A terminal the daemon refuses is gone: a new one is opened, as a reload would. */
  async #resync(terminal: number): Promise<void> {
    const run = ++this.#resyncs
    let gone = false
    for (let attempt = 1; ; attempt++) {
      try {
        await (gone ? this.#open() : this.#attach(terminal))
        this.#trouble(null)
        return
      } catch (e) {
        if (run !== this.#resyncs) return // another resync took over
        const message = e instanceof Error ? e.message : String(e)
        if (!gone && (e as { code?: unknown }).code === 'refused') {
          gone = true
          this.#storage.removeItem(STORED_TERMINAL)
          this.#trouble(`terminal ${terminal} is gone (${message}): opening a new one`)
          continue
        }
        this.#trouble(`${gone ? 'opening a new terminal' : 'resync'} failed (attempt ${attempt}): ${message}`)
        const closed = await Promise.race([this.closed.then(() => true), new Promise((r) => setTimeout(() => r(false), this.#retryMs))])
        if (closed) return
      }
    }
  }

  #onFrame(f: SdkFrame): void {
    if (f.terminal !== this.#terminal) return
    if (f.kind === 'snapshot') {
      this.#lastChunk = f.chunk
      this.#frame({ kind: 'snapshot', chunk: f.chunk, cols: f.cols, rows: f.rows, bytes: f.bytes })
      return
    }
    if (this.#lastChunk === null) return // output before the snapshot (an attach in flight) has nothing to land on
    // Chunks follow the snapshot's, wrapping at 2^32. A gap means bytes were missed: attach again for a fresh
    // snapshot rather than draw on a wrong screen.
    if (f.chunk !== (this.#lastChunk + 1) >>> 0) {
      console.warn(`chunk ${f.chunk} after ${this.#lastChunk}: resyncing`)
      void this.#resync(f.terminal)
      return
    }
    this.#lastChunk = f.chunk
    this.#frame({ kind: 'output', chunk: f.chunk, bytes: f.bytes })
  }
}
