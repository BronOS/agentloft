// The open folders: each read whole, then followed on disk. A watch only says that something changed; what is there,
// and what git ignores of it, is read again.

import { fresh, hidden, ordered } from './rows.js'

/** How many folders the host watches for one plugin. One past them is read again each time it is opened. */
export const MOST_WATCHED = 128
/** How many calls for a folder run at once: the host takes 16, and the person's own acts need some of them. */
const AT_ONCE = 6
/** The most entries of one folder. */
const MOST_ENTRIES = 100_000
/** Changes that come together are read together. */
const SETTLE_MS = 60

export class Folders {
  #host
  #open = new Map()
  #watched = 0
  #running = 0
  #waiting = []

  /**
   * `host`: `list(dir, after)`, one page of a folder; `watch(dir, handler)`, as `ctx.files.watch`; `changed(dir, names)`,
   * told after a folder was read again, with the names that are new; `gone(dir)`; `warn(error)`.
   */
  constructor(host) {
    this.#host = host
  }

  /** A folder's entries in order: as they are known while it is watched, else read now. */
  async open(dir) {
    let f = this.#open.get(dir)
    if (f?.entries && f.reg) return f.entries
    if (!f) this.#open.set(dir, (f = { dir, entries: null, kinds: new Map(), reading: null, again: false, reg: null, watching: false, timer: null, took: 0 }))
    await this.#read(f)
    void this.#watch(f)
    return f.entries
  }

  /** The entries known now; null for a folder that is not open. */
  entries(dir) {
    return this.#open.get(dir)?.entries ?? null
  }

  /** Reads an open folder again now, and tells of it. */
  async again(dir) {
    const f = this.#open.get(dir)
    if (f?.entries) await this.#reread(f)
  }

  /** Follows these folders only. */
  keep(dirs) {
    for (const [dir, f] of this.#open) if (!dirs.has(dir)) this.#drop(f)
  }

  async #slot(work) {
    if (this.#running >= AT_ONCE) await new Promise((go) => this.#waiting.push(go))
    else this.#running++
    try {
      return await work()
    } finally {
      // Handed on, so that nobody comes in between.
      const next = this.#waiting.shift()
      if (next) next()
      else this.#running--
    }
  }

  /** Reads the folder; one asked for while it is being read is read once more after that. */
  #read(f) {
    if (f.reading) {
      f.again = true
      return f.reading
    }
    const run = async () => {
      do {
        f.again = false
        const since = performance.now()
        const all = []
        await this.#slot(async () => {
          for (let after; ; ) {
            const page = await this.#host.list(f.dir, after)
            all.push(...page.entries)
            if (page.next === undefined || all.length >= MOST_ENTRIES) return
            after = page.next
          }
        })
        f.entries = ordered(all)
        f.kinds = new Map(f.entries.map((e) => [e.name, e.kind]))
        f.took = performance.now() - since
      } while (f.again)
    }
    f.reading = run().then(
      () => void (f.reading = null),
      (e) => {
        f.reading = null
        if (this.#open.get(f.dir) === f) this.#drop(f)
        throw e
      },
    )
    return f.reading
  }

  async #reread(f) {
    const before = f.kinds
    try {
      await this.#read(f)
    } catch (e) {
      // Gone, or closed to us: the folder above says so to the person.
      this.#host.warn(e)
      return this.#host.gone(f.dir)
    }
    if (this.#open.get(f.dir) === f) this.#host.changed(f.dir, fresh(before, f.entries))
  }

  #soon(f) {
    // A folder that is slow to read, or never at rest, is read with pauses as long as the reading.
    f.timer ??= setTimeout(() => {
      f.timer = null
      void this.#reread(f)
    }, Math.max(SETTLE_MS, f.took * 2))
  }

  async #watch(f) {
    if (f.watching || this.#watched >= MOST_WATCHED || this.#open.get(f.dir) !== f) return
    f.watching = true
    this.#watched++
    try {
      await this.#slot(async () => {
        // The host reads the folder once itself: the place is held until it has.
        let first
        const read = new Promise((go) => (first = go))
        const reg = await this.#host.watch(f.dir, (event) => {
          first()
          this.#heard(f, event)
        })
        if (this.#open.get(f.dir) !== f) return reg.dispose()
        f.reg = reg
        const late = setTimeout(first, 2000)
        await read
        clearTimeout(late)
      })
    } catch (e) {
      f.watching = false
      this.#watched--
      this.#host.warn(e)
    }
  }

  #heard(f, event) {
    if (this.#open.get(f.dir) !== f) return
    if (event.kind === 'gone') {
      this.#drop(f)
      return this.#host.gone(f.dir)
    }
    if (event.kind === 'snapshot') {
      const there = event.entries.filter((e) => !hidden(e.name))
      if (there.length !== f.kinds.size || there.some((e) => f.kinds.get(e.name) !== e.kind)) this.#soon(f)
      return
    }
    if (event.kind !== 'change' || hidden(event.name)) return
    // The rules of what git ignores reach every folder beneath.
    if (event.name === '.gitignore') for (const other of this.#open.values()) this.#soon(other)
    // Another text in a file changes nothing here.
    if (f.kinds.get(event.name) !== event.entry?.kind) this.#soon(f)
  }

  #drop(f) {
    this.#open.delete(f.dir)
    clearTimeout(f.timer)
    if (f.watching) this.#watched--
    f.watching = false
    f.reg?.dispose()
    f.reg = null
  }
}
