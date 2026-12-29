// The last list on this computer, so that it is there at once after a restart: what the items show, and nothing more. It is kept in
// parts, since one value holds 1 MiB at most.
//
// A change writes new parts first, then the head that names them, then takes the old parts away. So a stop anywhere between leaves
// a whole list, the old or the new one, and at most parts that no head names, which the next start takes away. The head also
// says whose list it is, by a mark that only the sign-in in the secret store has too: a list of anybody else is never shown.

const HEAD = 'list'
const PART = 'part/'
const PARTS = 16
const AGAIN_MS = 5_000
const AGAIN_MAX_MS = 300_000

/** Which part an entry is in: always the same one, so that a change writes few. */
function partOf(id) {
  let h = 0
  for (let i = 0; i < id.length; i++) h = (Math.imul(h, 31) + id.charCodeAt(i)) >>> 0
  return h % PARTS
}

export class Keep {
  /** What is written: by part, { key, json }. */
  #parts = new Map()
  /** The head is one written or taken up here, not somebody else's. */
  #mine = false
  /** Parts of a writing that failed. They go before the next one, so that however many fail, one lot is left. */
  #stray = new Set()
  #warned = false
  #line = Promise.resolve()
  /** Names of parts are never used again, whatever the clock and a restart do. */
  #run = crypto.randomUUID().slice(0, 13)
  #n = 0
  #o

  /** @param {{ store: object, time: import('./limit.js').Time, warn: (what: string) => void }} o `store`: `ctx.storage.app` */
  constructor(o) {
    this.#o = o
  }

  /**
   * The list of `owner`, and nothing of anybody else: what is there otherwise goes.
   * @returns {Promise<{ head: any, entries: any[] } | null>}
   */
  load(owner) {
    return this.#inLine(async () => {
      this.#parts.clear()
      this.#mine = false
      const { store } = this.#o
      let head
      try {
        head = (await store.get(HEAD))?.value
      } catch {
        this.#o.warn('The kept list cannot be read.')
        return null
      }
      if (!owner || head?.owner !== owner || !Array.isArray(head.parts)) {
        // Not waited for: a storage that does not let go of the old list must not hold up the new one.
        void this.drop()
        return null
      }
      this.#mine = true
      const read = await Promise.all(
        head.parts.map(async (key, n) => {
          if (typeof key !== 'string') return []
          const entries = (await store.get(key).catch(() => null))?.value
          // Unreadable: Gmail is asked for those again.
          if (!Array.isArray(entries)) return []
          this.#parts.set(n, { key, json: JSON.stringify(entries) })
          return entries
        }),
      )
      await this.#sweep().catch(() => {})
      return { head, entries: read.flat() }
    })
  }

  /** Keeps a list. `still` is asked before each write: once the account is another, nothing more of it is written. */
  save(head, entries, still) {
    return this.#inLine(async () => {
      const { store } = this.#o
      const parts = Array.from({ length: PARTS }, () => [])
      for (const e of entries) parts[partOf(e.id)].push(e)
      const next = new Map()
      const old = []
      const written = []
      try {
        for (const key of this.#stray) {
          if (!still()) return false
          await store.delete(key)
          this.#stray.delete(key)
        }
        for (const [n, list] of parts.entries()) {
          const had = this.#parts.get(n)
          const json = JSON.stringify(list)
          if (had?.json === json) next.set(n, had)
          else {
            if (had) old.push(had.key)
            if (!list.length) continue
            if (!still()) return false
            const key = `${PART}${n}/${this.#run}-${++this.#n}`
            // Before it is there: a writing that fails may have got through.
            written.push(key)
            await store.set(key, list)
            next.set(n, { key, json })
          }
        }
        if (!still()) return false
        await store.set(HEAD, { ...head, parts: Array.from({ length: PARTS }, (_, n) => next.get(n)?.key ?? null) })
      } catch {
        for (const key of written) this.#stray.add(key)
        if (!this.#warned) this.#o.warn('The list cannot be kept. It is read again after a restart.')
        this.#warned = true
        return false
      }
      this.#warned = false
      this.#parts = next
      this.#mine = true
      for (const key of old) await store.delete(key).catch(() => {})
      return true
    })
  }

  /**
   * Takes all of it away, however often it takes. Between two tries the line is free: a storage that does not let go of the old
   * list holds up no new one, and once that has a head only the old parts are left to take.
   */
  async drop() {
    await this.#inLine(() => {
      this.#parts.clear()
      this.#mine = false
    })
    const { store, time, warn } = this.#o
    for (let failed = 0; ; failed++) {
      try {
        await this.#inLine(async () => {
          // The head first: without it the parts are nobody's.
          if (!this.#mine) await store.delete(HEAD)
          await this.#sweep()
        })
        return
      } catch {
        if (!failed) warn('The kept list cannot be taken away yet.')
        const until = time.steady() + Math.min(AGAIN_MS * 2 ** Math.min(failed, 10), AGAIN_MAX_MS)
        while (time.steady() < until) await new Promise((go) => time.after(until - time.steady(), go))
      }
    }
  }

  /** Takes away the parts no head names. */
  async #sweep() {
    const { store } = this.#o
    const named = new Set([...this.#parts.values()].map((p) => p.key))
    let after
    do {
      const { keys, next } = await store.list({ prefix: PART, ...(after ? { after } : {}) })
      for (const { key } of keys) if (!named.has(key)) await store.delete(key)
      after = next
    } while (after)
    this.#stray.clear()
  }

  #inLine(work) {
    const done = this.#line.then(work)
    this.#line = done.catch(() => {})
    return done
  }
}
