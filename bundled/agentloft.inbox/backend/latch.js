/** One loop waits, others wake it. A wake while nobody waits is not lost, and many are one. */
export class Latch {
  #woken = false
  #go = null
  #timer

  wake() {
    this.#woken = true
    this.#go?.()
  }

  /** Until woken, or for `ms` at most. Answers whether it was woken. */
  async wait(ms) {
    if (!this.#woken) {
      await new Promise((go) => {
        this.#go = go
        this.#timer = setTimeout(go, ms)
      })
      clearTimeout(this.#timer)
      this.#go = null
    }
    const woken = this.#woken
    this.#woken = false
    return woken
  }

  /** `ms`, whatever wakes it: that is for the next `wait`. */
  pause(ms) {
    return new Promise((go) => (this.#timer = setTimeout(go, ms)))
  }

  /** Who waits here waits for good: its loop ends with it, and no timer is left. */
  stop() {
    clearTimeout(this.#timer)
    this.#go = null
  }
}
