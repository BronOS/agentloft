// What the person put off: by item and `rev`, until a time or until something new happens. It is all that Inbox keeps, and it
// holds ids and times only.
//
// The clock decides, never a timer: whoever asks says what time it is, so a computer that slept is right as soon as it is asked.

import { isId, isObject } from './items.js'

const KEY = 'snoozed'
/** At most, which is far below the 1 MiB that agentloft keeps under one key. */
const MOST = 1_000
/** An item may leave a list and come back: only one that was gone for so long is forgotten. */
const GONE_MS = 14 * 24 * 60 * 60_000

const keyOf = (source, id) => `${source} ${id}`
const isMs = (v) => Number.isSafeInteger(v)

export class Snoozes {
  /** By source and id: { source, id, rev, until, gone? }. `until` is `null` for "until something new comes", `gone` since when. */
  #all = new Map()
  #store
  #saved = Promise.resolve()

  constructor(store) {
    this.#store = store
  }

  /** What was kept. It fails when the storage does: taken for empty, the next snooze would write over all of it. */
  async load() {
    const kept = (await this.#store.get(KEY))?.value
    for (const v of Array.isArray(kept) ? kept : []) {
      if (!isObject(v) || !isId(v.source) || !isId(v.id) || !isId(v.rev) || !(v.until === null || isMs(v.until))) continue
      const { source, id, rev, until, gone } = v
      this.#all.set(keyOf(source, id), { source, id, rev, until, ...(isMs(gone) ? { gone } : {}) })
    }
  }

  /** The snooze that hides an item now. */
  of(source, item, now) {
    const s = this.#all.get(keyOf(source, item.id))
    return s?.rev === item.rev && (s.until === null || s.until > now) ? s : undefined
  }

  /** Puts an item off. Answers what takes that back: the snooze before it, or none, is there again. */
  async set(source, { id, rev }, until) {
    const before = this.#all.get(keyOf(source, id))
    if (!before && this.#all.size >= MOST) throw Object.assign(new Error('too many'), { code: 'full' })
    await this.#put(source, id, { source, id, rev, until })
    return () => this.#put(source, id, before)
  }

  /** What is not kept is not shown either. */
  async #put(source, id, snooze) {
    const key = keyOf(source, id)
    const was = this.#all.get(key)
    const put = (s) => (s ? this.#all.set(key, s) : this.#all.delete(key))
    put(snooze)
    try {
      await this.#save()
    } catch (e) {
      if (this.#all.get(key) === snooze) put(was)
      throw e
    }
  }

  /**
   * Forgets what is over: its time came, something new happened, or the item is long gone. `sources` has those that are on
   * by their plugin, and is `sure` when it knows who is. Answers whether something came back or went.
   */
  settle(sources, now) {
    let over = false
    let noted = false
    for (const [key, s] of this.#all) {
      const source = sources.get(s.source)
      const item = source?.item(s.id)
      // A list that was not read yet, or not lately, does not say that an item is gone.
      const missing = !item && (source ? source.sure : sources.sure)
      const timeUp = s.until !== null && s.until <= now
      if (timeUp || (item && item.rev !== s.rev) || (missing && now - s.gone > GONE_MS)) {
        this.#all.delete(key)
        over = true
      } else if (item ? s.gone !== undefined : missing && s.gone === undefined) {
        const { gone: _, ...rest } = s
        this.#all.set(key, item ? rest : { ...rest, gone: now })
        noted = true
      }
    }
    // When it fails, the next change writes it: until then the same is found over again after a start.
    if (over || noted) this.#save().catch(() => {})
    return over
  }

  /** Until all is written. */
  saved() {
    return this.#saved.catch(() => {})
  }

  #save() {
    const save = () => this.#store.set(KEY, [...this.#all.values()])
    return (this.#saved = this.#saved.then(save, save))
  }
}
