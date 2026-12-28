// One attachment to one terminal: the snapshot frame, then output frames in chunk order, with the terminal's size
// and exit events. A gap in the chunks means bytes were missed: it attaches again for a fresh snapshot rather than
// draw on a wrong screen. Shared by the desktop spike and the web client.
//
// Every subscription is undone by `dispose()`, which also ends a resync in progress, so a stream for a tab that is
// no longer shown never draws again.

import { ProtocolError, type Client, type Frame } from '../client.ts'
import type { TerminalAttachResult } from '../protocol.gen.ts'

export type StreamClient = Pick<Client, 'call' | 'onFrame' | 'on'>

export interface StreamSink {
  /** A fresh screen of its own size (it carries no reset of its own). */
  snapshot(cols: number, rows: number, bytes: Uint8Array): void
  output(bytes: Uint8Array): void
  size(cols: number, rows: number, owner: number | null): void
  exit(code: number | null): void
  /** Why the terminal cannot be shown right now; null once it can again. */
  trouble(message: string | null): void
}

export interface StreamOptions {
  viewport: { cols: number; rows: number }
  /** How long to wait between resync attempts, and before the retry after `limited` when no `retryMs` came. */
  retryMs?: number
  /** Resync attempts before it gives up and says so (each is a full attach). */
  maxResyncs?: number
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

export class TerminalStream {
  readonly terminal: number
  #client: StreamClient
  #sink: StreamSink
  #viewport: { cols: number; rows: number }
  #retryMs: number
  #maxResyncs: number
  /** The last chunk drawn; null until the snapshot after an attach arrives (output before it is dropped). */
  #lastChunk: number | null = null
  #offs: (() => void)[] = []
  #disposed = false
  #resyncing = false
  /** The run whose end the sink was told. */
  #exitedRun: number | null = null

  constructor(client: StreamClient, terminal: number, sink: StreamSink, opts: StreamOptions) {
    this.#client = client
    this.terminal = terminal
    this.#sink = sink
    this.#viewport = opts.viewport
    this.#retryMs = opts.retryMs ?? 1000
    this.#maxResyncs = opts.maxResyncs ?? 10
    this.#offs.push(
      client.onFrame((f) => this.#onFrame(f)),
      client.on('terminal.size', (d) => {
        if (d.terminal === terminal && !this.#disposed) sink.size(d.cols, d.rows, d.owner)
      }),
      // A run's end comes as its tab's new state; told once per run, however often the tab changes after.
      client.on('terminal.changed', (d) => {
        if (d.terminal !== terminal || this.#disposed || d.state.kind !== 'exited' || d.run === this.#exitedRun) return
        this.#exitedRun = d.run
        sink.exit(d.state.code)
      }),
    )
  }

  get disposed(): boolean {
    return this.#disposed
  }

  /** Its screen has come, and is not being fetched anew. */
  get drawn(): boolean {
    return this.#lastChunk !== null
  }

  /** Attaches (again, for a fresh snapshot). Refused with `limited`, it waits the time the daemon names and tries
   * once more. */
  async attach(): Promise<TerminalAttachResult> {
    try {
      return await this.#attachOnce()
    } catch (e) {
      if (!(e instanceof ProtocolError) || e.code !== 'limited' || this.#disposed) throw e
      await sleep(Math.min(e.retryMs ?? this.#retryMs, 10_000))
      if (this.#disposed) throw e
      return this.#attachOnce()
    }
  }

  async #attachOnce(): Promise<TerminalAttachResult> {
    this.#lastChunk = null // the snapshot frame follows the response; output before it has nothing to land on
    const r = await this.#client.call('terminal.attach', { terminal: this.terminal, ...this.#viewport })
    if (!this.#disposed) this.#sink.size(r.cols, r.rows, r.owner)
    return r
  }

  /** Reports this client's viewport; the daemon resizes only for the size owner. */
  viewport(cols: number, rows: number): void {
    if (this.#viewport.cols === cols && this.#viewport.rows === rows) return
    this.#viewport = { cols, rows }
    if (this.#disposed) return
    this.#client.call('terminal.viewport', { terminal: this.terminal, cols, rows }).catch(() => {})
  }

  /** Stops drawing and stops watching. */
  async detach(): Promise<void> {
    if (this.#disposed) return
    this.dispose()
    await this.#client.call('terminal.detach', { terminal: this.terminal }).catch(() => {})
  }

  /** Stops drawing, without telling the daemon (the connection is gone, or a new stream takes over). */
  dispose(): void {
    this.#disposed = true
    for (const off of this.#offs) off()
    this.#offs = []
  }

  #onFrame(f: Frame): void {
    if (this.#disposed || f.terminal !== this.terminal) return
    if (f.kind === 'snapshot') {
      this.#lastChunk = f.chunk
      this.#sink.snapshot(f.cols, f.rows, f.bytes)
      return
    }
    if (this.#lastChunk === null) return
    // Chunks follow the snapshot's, wrapping at 2^32.
    if (f.chunk !== (this.#lastChunk + 1) >>> 0) {
      this.#lastChunk = null
      void this.#resync()
      return
    }
    this.#lastChunk = f.chunk
    this.#sink.output(f.bytes)
  }

  async #resync(): Promise<void> {
    if (this.#resyncing) return
    this.#resyncing = true
    try {
      for (let attempt = 1; !this.#disposed; attempt++) {
        try {
          await this.#attachOnce()
          this.#sink.trouble(null)
          return
        } catch (e) {
          if (this.#disposed) return
          const message = e instanceof Error ? e.message : String(e)
          if (e instanceof ProtocolError && e.code === 'refused') {
            this.#sink.trouble(`this terminal is gone (${message})`)
            return
          }
          if (attempt >= this.#maxResyncs) {
            this.#sink.trouble(`could not catch up with this terminal (${message})`)
            return
          }
          this.#sink.trouble(`catching up with this terminal (attempt ${attempt}): ${message}`)
          await sleep(this.#retryMs)
        }
      }
    } finally {
      this.#resyncing = false
    }
  }
}
