// Only the visible terminal is attached. A tab switch detaches the old terminal and attaches the new one, debounced
// so a run of quick switches (clicks, a held key) attaches once. A new run of the same tab ("Run again") attaches
// again; a new connection attaches the shown terminal again. A tab with nothing to show (stopped, folder missing) is
// not attached.

import type { LiveClient } from '../session/session.ts'
import { TerminalStream, type StreamSink } from '@agentloft/sdk/xterm/stream.ts'

export interface Target {
  terminal: number
  run: number
}

export const sameRun = (a: Target | null, b: Target | null): boolean => a !== null && b !== null && a.terminal === b.terminal && a.run === b.run

export interface VisibleOptions {
  sink: StreamSink & { clear(): void }
  viewport: () => { cols: number; rows: number }
  debounceMs?: number
  retryMs?: number
  /** An attach that failed (after its one retry on `limited`). */
  onError?: (terminal: number, error: unknown) => void
  /** An attach that worked, for the stream that is current (its run named), even if a switch away is waiting. */
  onAttached?: (attached: Target) => void
}

export class VisibleTerminal {
  #opts: VisibleOptions
  #client: LiveClient | null = null
  #target: Target | null = null
  #stream: TerminalStream | null = null
  #shown: Target | null = null
  #timer: ReturnType<typeof setTimeout> | null = null
  /** Attaches sent, for tests and the e2e check. */
  attaches = 0

  constructor(opts: VisibleOptions) {
    this.#opts = opts
  }

  get stream(): TerminalStream | null {
    return this.#stream
  }

  /** The terminal on screen: what keys go to, even while its attach waits out a switch. */
  get target(): Target | null {
    return this.#target
  }

  /** The terminal whose text is drawn. Null while a switch waits: the text is still the one's before. */
  get drawn(): Target | null {
    return this.#stream !== null && sameRun(this.#shown, this.#target) ? this.#target : null
  }

  /** The terminal whose own screen has come: the text and the modes (the mouse's too) are its program's. */
  get ready(): Target | null {
    return this.#stream?.drawn ? this.drawn : null
  }

  setClient(client: LiveClient | null): void {
    if (client === this.#client) return
    // The old connection's attachments ended with it: nothing to detach.
    this.#stream?.dispose()
    this.#stream = null
    this.#shown = null
    this.#client = client
    if (client) this.#switch()
  }

  show(target: Target | null): void {
    if (target === this.#target || sameRun(target, this.#target)) return
    this.#target = target
    if (this.#timer !== null) clearTimeout(this.#timer)
    this.#timer = null
    // The first terminal shown is attached at once; after that, a switch waits for the switching to stop.
    if (this.#stream === null && this.#shown === null) return this.#switch()
    this.#timer = setTimeout(() => {
      this.#timer = null
      this.#switch()
    }, this.#opts.debounceMs ?? 150)
  }

  /** Reports the viewport to the shown terminal. */
  viewport(cols: number, rows: number): void {
    this.#stream?.viewport(cols, rows)
  }

  dispose(): void {
    if (this.#timer !== null) clearTimeout(this.#timer)
    void this.#stream?.detach()
    this.#stream = null
    this.#client = null
  }

  #switch(): void {
    const client = this.#client
    const target = this.#target
    const old = this.#stream
    this.#stream = null
    this.#shown = target
    if (old) {
      // A new run of the same terminal attaches again (a resync); another terminal is detached first.
      if (target && old.terminal === target.terminal) old.dispose()
      else void old.detach()
    }
    this.#opts.sink.clear()
    if (!client || !target) return
    const stream = new TerminalStream(client, target.terminal, this.#opts.sink, {
      viewport: this.#opts.viewport(),
      ...(this.#opts.retryMs === undefined ? {} : { retryMs: this.#opts.retryMs }),
    })
    this.#stream = stream
    this.attaches++
    stream.attach().then(
      () => {
        if (!stream.disposed && this.#stream === stream) this.#opts.onAttached?.(target)
      },
      (e: unknown) => {
        if (!stream.disposed) this.#opts.onError?.(target.terminal, e)
      },
    )
  }
}
