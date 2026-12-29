// Time, and how fast Gmail is asked: a clock that neither sleep nor a set clock confuses, something to wait on, and the pace of
// the calls.

/**
 * What Gmail's calls cost, in Google's quota units; a person has 6,000 a minute in one Google app:
 * https://developers.google.com/workspace/gmail/api/reference/quota
 */
export const UNITS = { profile: 1, labels: 1, history: 2, threads: 10, thread: 40, wholeThread: 120, attachment: 20, setUnread: 10 }
/** Up to where each kind of work may fill the minute: reading the list leaves room for a mail's text, and that for a mark. */
export const CEILING = { list: 4_800, text: 5_400, mark: 5_900 }
export const MINUTE = 60_000
/** A wait is never one long timer: a computer that slept looks again this soon after it woke. */
const SLICE_MS = 15_000

/** The time, for all that waits here. A test plays one of its own. */
export class Time {
  #wall = Date.now()
  #run = performance.now()
  #steady = 0

  now() {
    return Date.now()
  }

  /**
   * Milliseconds that only grow. The run clock may stand still while the computer sleeps, the wall clock may be set: so the
   * wall clock counts only when it is far ahead, and never when it goes back.
   */
  steady() {
    const [wall, run] = [Date.now(), performance.now()]
    const [byWall, byRun] = [wall - this.#wall, run - this.#run]
    this.#steady += byWall > byRun + 1000 ? byWall : byRun
    this.#wall = wall
    this.#run = run
    return this.#steady
  }

  /** Calls `then` in `ms`, or earlier: who waits looks at the clock again. Answers how to give it up. */
  after(ms, then) {
    const timer = setTimeout(then, Math.min(ms, SLICE_MS))
    return () => clearTimeout(timer)
  }
}

/** One loop waits, others wake it. A wake while nobody waits is not lost, and many are one. */
export class Latch {
  #woken = false
  #go = null
  #time

  constructor(time) {
    this.#time = time
  }

  wake() {
    this.#woken = true
    this.#go?.()
  }

  /** Until woken, or for `ms` at most. */
  async wait(ms = Infinity) {
    if (!this.#woken) {
      let giveUp
      await new Promise((go) => {
        this.#go = go
        if (ms !== Infinity) giveUp = this.#time.after(ms, go)
      })
      giveUp?.()
      this.#go = null
    }
    this.#woken = false
  }
}

/** Keeps the calls of any minute under their ceiling, and holds all of them back for as long as Gmail asks. */
export class Pace {
  /** The last minute's calls: { at, units }, the earliest first. */
  #spent = []
  #heldUntil = 0
  #time

  constructor(time) {
    this.#time = time
  }

  /** Gmail said when to come back. */
  hold(ms) {
    this.#heldUntil = Math.max(this.#heldUntil, this.#time.steady() + ms)
  }

  /** How long Gmail still wants to be left alone. */
  held() {
    return Math.max(0, this.#heldUntil - this.#time.steady())
  }

  /** An earlier run of the plugin used so much of a minute that is over in `ms`. */
  before(units, ms) {
    this.#spent.unshift({ at: this.#time.steady() + ms - MINUTE, units })
  }

  /** What the last minute has used. */
  used() {
    const now = this.#time.steady()
    while (this.#spent.length && now - this.#spent[0].at >= MINUTE) this.#spent.shift()
    return this.#spent.reduce((n, s) => n + s.units, 0)
  }

  /** How long until `units` more fit under `ceiling`; counted as spent when they do now. */
  take(units, ceiling) {
    let sum = this.used() + units
    const now = this.#time.steady()
    if (sum <= ceiling) {
      this.#spent.push({ at: now, units })
      return 0
    }
    for (const s of this.#spent) {
      sum -= s.units
      if (sum <= ceiling) return s.at + MINUTE - now
    }
    return MINUTE
  }

  /** Waits until `units` fit. Rejects with the signal's reason. */
  async room(units, ceiling, signal) {
    for (;;) {
      signal?.throwIfAborted()
      const ms = this.take(units, ceiling)
      if (ms === 0) return
      await new Promise((go) => {
        const done = () => (giveUp(), signal?.removeEventListener('abort', done), go())
        const giveUp = this.#time.after(ms, done)
        signal?.addEventListener('abort', done)
      })
    }
  }
}

/** Runs at most `n` at once, the others in the order they came. */
export function lanes(n) {
  const waiting = []
  let running = 0
  return async (work) => {
    if (running >= n) await new Promise((go) => waiting.push(go))
    else running++
    try {
      return await work()
    } finally {
      const next = waiting.shift()
      if (next) next()
      else running--
    }
  }
}

/**
 * Runs what a handler asks for as the plugin's own work. A handler's calls to agentloft end with the call it answers, which its
 * caller may give up; a mark on its way to Gmail, or a list to be kept, must not. So make it where no handler runs.
 */
export function background() {
  const jobs = []
  let go
  const loop = async () => {
    for (;;) {
      if (!jobs.length) await new Promise((wake) => (go = wake))
      jobs.shift()?.()
    }
  }
  void loop()
  return (work) =>
    new Promise((yes, no) => {
      jobs.push(() => void Promise.resolve().then(work).then(yes, no))
      go?.()
    })
}
