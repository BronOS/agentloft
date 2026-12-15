// Keystroke latency, per key: from the keydown's `event.timeStamp` (t0) to the first xterm.js render after the
// write of the frame that holds the key's echo (t1). The page cannot see pixels, so t1 misses the compositor and
// the display (about a frame) and t0 misses the path from the keyboard to WebKit. Raw samples are kept; the
// percentiles are computed outside the page.
//
// Matching assumes one key in flight, as the driver types (15 keys a second, echo far faster than 66 ms): a keydown
// becomes a sample when xterm.js turns it into data, and the sample takes the first later output frame that holds its
// echo. Output with no key waiting (the line `cat` prints back after Enter) is ignored.

export type Sample = {
  /** Order of the key in the run, from 0. */
  i: number
  /** `KeyboardEvent.key` and the data xterm.js produced for it. */
  key: string
  data: string
  /** Milliseconds on the page's clock (`performance.now()` origin). */
  t0: number
  /** When the keydown handler ran; `tKeydown - t0` is WebKit's dispatch delay. */
  tKeydown: number
  /** When the data was handed to the transport. */
  tSend: number
  /** When the output frame holding the echo arrived, was parsed by xterm.js, and was first rendered. */
  tFrame: number | null
  tParsed: number | null
  t1: number | null
  chunk: number | null
  /** t1 - t0, or null when no echo was rendered within the timeout. */
  latency: number | null
}

type Pending = { t0: number; tKeydown: number; key: string }
type Live = Sample & { echo: string }

const TIMEOUT_MS = 1000
const decoder = new TextDecoder()

export class Latency {
  readonly samples: Sample[] = []
  #pending: Pending[] = []
  #awaiting: Live[] = []
  #rendering: Live[] = []
  #next = 0
  #flushTimer: ReturnType<typeof setTimeout> | undefined
  readonly #flush: (samples: Sample[]) => void

  constructor(flush: (samples: Sample[]) => void) {
    this.#flush = flush
  }

  /** A keydown that may produce data. Call in the capture phase, before xterm.js sees it. */
  keydown(event: KeyboardEvent): void {
    if (event.metaKey || ['Shift', 'Control', 'Alt', 'Meta', 'CapsLock'].includes(event.key)) return
    const now = performance.now()
    this.#pending = this.#pending.filter((p) => now - p.tKeydown < TIMEOUT_MS)
    this.#pending.push({ t0: event.timeStamp, tKeydown: now, key: event.key })
  }

  /** Data xterm.js produced, just before it goes to the transport. */
  data(data: string): void {
    const pending = this.#pending.shift()
    if (!pending) return
    // One printable character or Enter: a typed key whose echo we can find. Anything else (a paste, an escape
    // sequence) drops the keys waiting, so they are not matched to the wrong echo.
    if (!(data === '\r' || (data.length === 1 && data >= ' ' && data !== '\x7f'))) {
      this.#pending = []
      return
    }
    const sample: Live = {
      i: this.#next++,
      key: pending.key,
      data,
      t0: pending.t0,
      tKeydown: pending.tKeydown,
      tSend: performance.now(),
      tFrame: null,
      tParsed: null,
      t1: null,
      chunk: null,
      latency: null,
      echo: data === '\r' ? '\r\n' : data,
    }
    this.#awaiting.push(sample)
  }

  /** An output frame arrived. Returns the callback to pass to `term.write`, when the frame holds an echo. */
  frame(bytes: Uint8Array, chunk: number): (() => void) | undefined {
    if (this.#awaiting.length === 0) return undefined
    const now = performance.now()
    this.#expire(now)
    const text = decoder.decode(bytes)
    const hit: Live[] = []
    let from = 0
    while (this.#awaiting.length > 0) {
      const sample = this.#awaiting[0]!
      const at = text.indexOf(sample.echo, from)
      if (at < 0) break
      from = at + sample.echo.length
      sample.tFrame = now
      sample.chunk = chunk
      hit.push(this.#awaiting.shift()!)
    }
    if (hit.length === 0) return undefined
    return () => {
      const parsed = performance.now()
      for (const s of hit) s.tParsed = parsed
      this.#rendering.push(...hit)
    }
  }

  /** xterm.js rendered: every parsed echo is now on screen (as far as the page can tell). */
  render(): void {
    if (this.#rendering.length === 0) return
    const now = performance.now()
    for (const s of this.#rendering.splice(0)) {
      s.t1 = now
      s.latency = now - s.t0
      this.#done(s)
    }
  }

  #expire(now: number): void {
    while (this.#awaiting.length > 0 && now - this.#awaiting[0]!.tSend > TIMEOUT_MS) this.#done(this.#awaiting.shift()!)
  }

  #done(sample: Live): void {
    const { echo: _, ...rest } = sample
    this.samples.push(rest)
    // Write the file away from the next key: right after a line ends (the driver sends Enter every 64 keys), or
    // when typing pauses.
    clearTimeout(this.#flushTimer)
    this.#flushTimer = setTimeout(() => this.#flush(this.samples), sample.data === '\r' ? 20 : 1500)
  }

  /** p50 and p99 of what is done, for the status bar only (the run's numbers come from the raw samples). */
  summary(): { n: number; p50: number | null; p99: number | null; missed: number } {
    const values = this.samples.flatMap((s) => (s.latency === null ? [] : [s.latency])).sort((a, b) => a - b)
    const pick = (q: number) => (values.length ? values[Math.min(values.length - 1, Math.ceil(q * values.length) - 1)]! : null)
    return { n: values.length, p50: pick(0.5), p99: pick(0.99), missed: this.samples.length - values.length }
  }
}
