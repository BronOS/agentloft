// Posts made before the window has connected the page: kept in order, up to 256 messages or 4 MiB, then refused
// (caps refuse, never cut).

export const QUEUE_MESSAGES = 256
export const QUEUE_BYTES = 4 * 1024 * 1024

export class Queue<T> {
  #items: { item: T; bytes: number }[] = []
  #bytes = 0

  /** False when the item would pass a cap; nothing is queued then. */
  push(item: T, bytes: number): boolean {
    if (this.#items.length >= QUEUE_MESSAGES || this.#bytes + bytes > QUEUE_BYTES) return false
    this.#items.push({ item, bytes })
    this.#bytes += bytes
    return true
  }

  drain(): T[] {
    const out = this.#items.map((e) => e.item)
    this.#items = []
    this.#bytes = 0
    return out
  }

  get length(): number {
    return this.#items.length
  }
}
