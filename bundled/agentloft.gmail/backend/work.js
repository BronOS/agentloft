// What one mail may cost. No loop over a mail grows faster than the mail does, but a sheet of thousands of rules over thousands of
// elements, or tags nested as deep as they go, is much work all the same, and every mail here waits for the one being read. So
// what can multiply counts its steps, and past the limit the mail is read again as words alone (document.js), which it says.

/** Of one message, and of all in a thread together. A newsletter takes some 100,000. The slowest million is about 60 ms. */
export const STEPS = 12_000_000
export const THREAD_STEPS = 40_000_000

export class TooMuchWork extends Error {}

export class Work {
  #left
  constructor(steps = STEPS) {
    this.#left = steps
  }
  get left() {
    return Math.max(0, this.#left)
  }
  take(steps) {
    if ((this.#left -= steps) < 0) throw new TooMuchWork('too much work for one mail')
  }
}
