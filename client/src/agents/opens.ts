// How often a view may open the Send to agent popover: 5 times a minute each, so a page cannot keep asking.

export const OPENS_A_MINUTE = 5
const MINUTE = 60_000

export class Opens {
  #at = new Map<number, number[]>()

  /** Counts an open by view `placement` at `now` (ms) and says whether it may open. A refused open is not counted. */
  take(placement: number, now: number): boolean {
    const recent = (this.#at.get(placement) ?? []).filter((t) => now - t < MINUTE)
    if (recent.length >= OPENS_A_MINUTE) {
      this.#at.set(placement, recent)
      return false
    }
    recent.push(now)
    this.#at.set(placement, recent)
    return true
  }
}
