// Keystroke latency, per key: from the keydown's `event.timeStamp` (t0) to the first xterm.js render after the
// write of the frame that holds the key's echo (t1). The page cannot see pixels, so t1 misses the compositor and
// the display (about a frame) and t0 misses the path from the keyboard to WebKit. Raw samples are kept; the
// percentiles are computed outside the page.
//
// Every keydown that may type a character gets a sample, timed or missed: a key that produced no data, whose echo
// never came, or that was not rendered within the timeout is written with `missed` set and `latency: null`, so a
// lost key counts as a failure rather than disappearing. A frame is matched against every key still waiting, oldest
// first, so one lost echo does not hold the keys after it. Echoes come in typing order, so once a line's Enter is
// echoed, a key of that line still waiting has lost its echo and is missed; the copy of the line `cat` prints right
// after the Enter is skipped, so it is never taken for an echo.

export type Missed = 'no-data' | 'no-echo' | 'no-render'

export type Sample = {
  /** Order of the key in the run, from 0. */
  i: number
  /** `KeyboardEvent.key` and the data xterm.js produced for it (null when it produced none). */
  key: string
  data: string | null
  /** Milliseconds on the page's clock (`performance.now()` origin). */
  t0: number
  /** When the keydown handler ran; `tKeydown - t0` is WebKit's dispatch delay. */
  tKeydown: number
  /** When the data was handed to the transport. */
  tSend: number | null
  /** When the output frame holding the echo arrived, was parsed by xterm.js, and was first rendered. */
  tFrame: number | null
  tParsed: number | null
  t1: number | null
  chunk: number | null
  /** t1 - t0, or null when the key was missed. */
  latency: number | null
  /** Why the key has no latency: no data from xterm.js, no echo, or no render, each within the timeout. */
  missed: Missed | null
}

/** `line`: for an Enter, the text typed on its line, which `cat` prints back after the Enter's echo. */
type Live = Sample & { echo: string; line: string }

export const TIMEOUT_MS = 1000
/** Keys that type nothing by themselves. */
const NOT_TYPING = ['Shift', 'Control', 'Alt', 'Meta', 'CapsLock', 'Dead', 'Process']
const decoder = new TextDecoder()

export class Latency {
  readonly samples: Sample[] = []
  /** Keydowns not yet turned into data. */
  #pending: Live[] = []
  /** Sent, waiting for the frame holding the echo. */
  #awaiting: Live[] = []
  /** Echo written, waiting for a render. */
  #rendering: Live[] = []
  #next = 0
  /** The keydown being dispatched right now, if any: the one whose data xterm.js is about to produce. */
  #current: Live | null = null
  /** What was typed since the last Enter. */
  #line = ''
  /** The copy of a line `cat` will print, when it was not in the frame that held the Enter's echo. */
  #catCopy: string | null = null
  #flushTimer: ReturnType<typeof setTimeout> | undefined
  #expiry: ReturnType<typeof setInterval> | undefined
  readonly #flush: (samples: Sample[]) => void
  readonly #timeoutMs: number

  constructor(flush: (samples: Sample[]) => void, opts: { timeoutMs?: number } = {}) {
    this.#flush = flush
    this.#timeoutMs = opts.timeoutMs ?? TIMEOUT_MS
  }

  /** A keydown that may produce data. Call in the capture phase, before xterm.js sees it. */
  keydown(event: KeyboardEvent): void {
    if (event.metaKey || event.isComposing || NOT_TYPING.includes(event.key)) return
    const sample: Live = {
      i: this.#next++,
      key: event.key,
      data: null,
      t0: event.timeStamp,
      tKeydown: performance.now(),
      tSend: null,
      tFrame: null,
      tParsed: null,
      t1: null,
      chunk: null,
      latency: null,
      missed: null,
      echo: '',
      line: '',
    }
    this.#pending.push(sample)
    // xterm.js turns a keydown into data within the same dispatch; data later than that (an IME or dead-key commit)
    // belongs to the oldest key waiting.
    this.#current = sample
    queueMicrotask(() => {
      if (this.#current === sample) this.#current = null
    })
    this.#watch()
  }

  /** Data xterm.js produced, just before it goes to the transport. */
  data(data: string): void {
    // One printable character or Enter: a typed key whose echo we can find. Anything else (a paste, an escape
    // sequence) is not a timed key: the keys waiting for data are dropped, so they are not matched to it.
    const current = this.#current
    this.#current = null
    const line = this.#line
    this.#line = data === '\r' ? '' : line + data
    if (!(data === '\r' || ([...data].length === 1 && data >= ' ' && data !== '\x7f'))) {
      // Not a timed key: drop the keydown that produced it (an arrow, Tab); data no key produced (a paste, a mouse
      // report) leaves the waiting keys alone.
      if (current) this.#pending.splice(this.#pending.indexOf(current), 1)
      return
    }
    const sample = current ?? this.#pending[0]
    if (!sample) return
    this.#pending.splice(this.#pending.indexOf(sample), 1)
    sample.data = data
    sample.tSend = performance.now()
    sample.echo = data === '\r' ? '\r\n' : data
    sample.line = line
    this.#awaiting.push(sample)
  }

  /** An output frame arrived. Returns the callback to pass to `term.write`, when the frame holds an echo. */
  frame(bytes: Uint8Array, chunk: number): (() => void) | undefined {
    if (this.#awaiting.length === 0) return undefined
    const now = performance.now()
    const text = decoder.decode(bytes)
    const hit: Live[] = []
    let from = 0
    if (this.#catCopy !== null) {
      if (text.startsWith(this.#catCopy)) from = this.#catCopy.length
      this.#catCopy = null
    }
    for (const sample of [...this.#awaiting]) {
      if (!this.#awaiting.includes(sample)) continue // ended as missed by an Enter below
      // A key before a waiting Enter has its echo before the Enter's.
      const enterAfter = this.#awaiting.some((s) => s.i > sample.i && s.echo === '\r\n')
      const end = enterAfter && sample.echo !== '\r\n' ? text.indexOf('\r\n', from) : -1
      const at = text.indexOf(sample.echo, from)
      if (at < 0 || (end >= 0 && at >= end)) continue // its echo is not here (lost, or later): later keys may match
      from = at + sample.echo.length
      sample.tFrame = now
      sample.chunk = chunk
      hit.push(sample)
      this.#awaiting.splice(this.#awaiting.indexOf(sample), 1)
      if (sample.echo === '\r\n') {
        // The keys of this line that are still waiting lost their echo; `cat`'s copy of the line is not an echo.
        for (const lost of this.#awaiting.filter((s) => s.i < sample.i)) this.#miss(this.#awaiting, lost, 'no-echo')
        const copy = sample.line + '\r\n'
        if (from === text.length) this.#catCopy = copy
        else if (text.startsWith(copy, from)) from += copy.length
      }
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

  /** Ends every key older than the timeout as missed; runs on a timer, so it needs no frame to arrive. */
  expire(now = performance.now()): void {
    const old = (s: Live) => now - s.tKeydown >= this.#timeoutMs
    for (const [queue, why] of [
      [this.#pending, 'no-data'],
      [this.#awaiting, 'no-echo'],
      [this.#rendering, 'no-render'],
    ] as const) {
      for (const s of queue.filter(old)) this.#miss(queue, s, why)
    }
    if (this.#waiting() === 0) {
      clearInterval(this.#expiry)
      this.#expiry = undefined
    }
  }

  #miss(queue: Live[], sample: Live, why: Missed): void {
    queue.splice(queue.indexOf(sample), 1)
    sample.missed = why
    this.#done(sample)
  }

  #waiting(): number {
    return this.#pending.length + this.#awaiting.length + this.#rendering.length
  }

  #watch(): void {
    this.#expiry ??= setInterval(() => this.expire(), Math.max(10, this.#timeoutMs / 4))
  }

  #done(sample: Live): void {
    const { echo: _, line: __, ...rest } = sample
    this.samples.push(rest)
    this.samples.sort((a, b) => a.i - b.i)
    // Write the file away from the next key: right after a line ends (the driver sends Enter every 64 keys), or
    // when typing pauses.
    clearTimeout(this.#flushTimer)
    this.#flushTimer = setTimeout(() => this.#flush(this.samples), sample.data === '\r' ? 20 : 1500)
  }

  /** Stops the timers (tests; the page never stops measuring). */
  stop(): void {
    clearInterval(this.#expiry)
    clearTimeout(this.#flushTimer)
  }

  /** p50 and p99 of what is done, for the status bar only (the run's numbers come from the raw samples). */
  summary(): { n: number; p50: number | null; p99: number | null; missed: number } {
    const values = this.samples.flatMap((s) => (s.latency === null ? [] : [s.latency])).sort((a, b) => a - b)
    const pick = (q: number) => (values.length ? values[Math.min(values.length - 1, Math.ceil(q * values.length) - 1)]! : null)
    return { n: values.length, p50: pick(0.5), p99: pick(0.99), missed: this.samples.length - values.length }
  }
}
