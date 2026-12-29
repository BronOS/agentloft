// Read and unread: the person's marks on their way to Gmail, over what Gmail last said.
//
// - A mark shows at once. It stays until Gmail has taken it, and then it is what Gmail says; refused, it is gone, and the item is
//   what Gmail said last, which may be news since the press.
// - Marks of one thread go one after another in the order they were made, so the last one wins at Gmail too, and each of who
//   asked hears about their own.
// - An answer about a thread that was asked for before a mark was done may be older than the mark. Its read state is not taken,
//   and the thread is read once more.

import { GmailError } from './http.js'

/** Marks that wait: more than a person can press, and an end for a program that does not stop. */
const MAX_WAITING = 500

export class Marks {
  /** By thread: { left: [{ read }, …], line }: the marks made and not settled, in order, and the last one's turn. */
  #open = new Map()
  /** When the last mark of a thread was done, by `#beat`. */
  #done = new Map()
  #beat = 0
  #o

  /**
   * @param {{ send: (id: string, read: boolean) => Promise<void>, done: (id: string, read: boolean) => void,
   *   changed: () => void }} o `send` marks at Gmail; `done` is told what Gmail took, before `changed`
   */
  constructor(o) {
    this.#o = o
  }

  /** What to show of a thread whose state at Gmail is `read`. */
  of(id, read) {
    return this.#open.get(id)?.left.at(-1)?.read ?? read
  }

  /** The time now, to give `believes` later. */
  beat() {
    return ++this.#beat
  }

  /** Whether a read state that was asked for at `beat` is newer than every mark that Gmail took. */
  believes(id, beat) {
    return beat > (this.#done.get(id) ?? 0)
  }

  get full() {
    return [...this.#open.values()].reduce((n, x) => n + x.left.length, 0) >= MAX_WAITING
  }

  /** Marks a thread, at once here and then at Gmail. Rejects as `send` does. */
  async set(id, read) {
    const mine = { read }
    const open = this.#open.get(id) ?? { left: [], line: Promise.resolve() }
    this.#open.set(id, open)
    open.left.push(mine)
    this.#o.changed()
    const sent = open.line.then(() => {
      if (this.#open.get(id) !== open) throw new GmailError('cancelled', 'The account changed meanwhile.')
      return this.#o.send(id, read)
    })
    open.line = sent.catch(() => {})
    let ok = false
    try {
      await sent
      ok = true
    } finally {
      // Gone together with its account otherwise: nothing here is about it any more.
      if (this.#open.get(id) === open) {
        open.left.splice(open.left.indexOf(mine), 1)
        if (!open.left.length) this.#open.delete(id)
        if (ok) {
          this.#done.set(id, this.beat())
          this.#o.done(id, read)
        }
        this.#o.changed()
      }
    }
  }

  /** Another account: what still waits is never sent. */
  clear() {
    this.#open.clear()
    this.#done.clear()
  }

  /** No answer from before now can still come: when marks were done no longer matters. */
  forget() {
    this.#done.clear()
  }
}
