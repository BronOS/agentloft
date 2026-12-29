// What may not be here as Gmail has it, and when to ask again. One rule, whatever the reason: a thread whose reading failed, whose
// answer was older than the list, or that was marked is in doubt until an answer about it can be believed. It is read again
// soon, then after waits that grow for that thread alone, up to MOST_MS. So one bad answer costs seconds, and a mail that Gmail
// never gives costs a few calls an hour and holds up no other.
//
// The list itself is in doubt in the same way, as LIST: nothing at Google says that a search knows of a change as soon as the
// history does.

const FIRST_MS = 10_000
export const MOST_MS = 30 * 60_000

/** The list of threads, among the ids of threads. */
export const LIST = ''

export class Doubts {
  /** By id: { tries, due, history? }. `history` is what the list said when the reading failed: with another one it is news. */
  #open = new Map()
  #time

  /** @param {import('./limit.js').Time} time */
  constructor(time) {
    this.#time = time
  }

  /** It may be another by now: read again soon. */
  raise(id) {
    const was = this.#open.get(id)
    const due = this.#time.steady() + FIRST_MS
    this.#open.set(id, { tries: was?.tries ?? 0, due: Math.min(was?.due ?? due, due) })
  }

  /** It was asked for, and is still in doubt: longer each time. */
  failed(id, history) {
    const tries = this.tries(id) + 1
    this.#open.set(id, { tries, due: this.#time.steady() + wait(tries), history })
  }

  settle(id) {
    this.#open.delete(id)
  }

  has(id) {
    return this.#open.has(id)
  }

  tries(id) {
    return this.#open.get(id)?.tries ?? 0
  }

  /** Whether one that is in doubt is to be read now that the list has it with `history`. */
  wants(id, history) {
    const d = this.#open.get(id)
    return d.history !== history || d.due <= this.#time.steady()
  }

  /** When the first one is due, on the steady clock. */
  next() {
    return Math.min(...[...this.#open.values()].map((d) => d.due))
  }

  /** After a look: what was due and not reached has its turn later, so that no look follows another at once. */
  putOff() {
    const now = this.#time.steady()
    for (const d of this.#open.values()) if (d.due <= now) d.due = now + wait(Math.max(d.tries, 1))
  }

  /** The threads that are not in the list are no longer looked for. */
  only(ids) {
    for (const id of this.#open.keys()) if (id !== LIST && !ids.has(id)) this.#open.delete(id)
  }

  clear() {
    this.#open.clear()
  }
}

/** 10 s, 20 s, 40 s … */
const wait = (tries) => Math.min(FIRST_MS * 2 ** (tries - 1), MOST_MS)
