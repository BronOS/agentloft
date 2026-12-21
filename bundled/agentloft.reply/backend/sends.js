// The sends whose outcome has not come yet, each with the reply and the notes it carried, in the plugin's store: an
// outcome that comes after the backend started again still clears what was sent. The app's store, not a project's: an
// outcome names no project, and the agents may not be known yet when it comes. One key a send (its notes may come to
// 64 KiB), and an index of them, oldest first, so the oldest go first past the cap. One change at a time.

/** Sends remembered at most. */
export const SENDS_MAX = 64
export const SENDS = 'sends'

/** The key of one send. */
export const sendKey = (id) => `send:${id}`

/**
 * @typedef {{ project: any, key: string, sent: unknown[] }} Sent
 * @typedef {{
 *   get(key: string): Promise<{ value: unknown } | null>,
 *   set(key: string, value: any): Promise<unknown>,
 *   delete(key: string): Promise<void>,
 * }} Store
 */

export class Sends {
  /** @param {Store} store */
  constructor(store) {
    this.store = store
    /** The last change queued. @type {Promise<unknown>} */
    this.queue = Promise.resolve()
  }

  /** Remembers a send until its outcome; the oldest past the cap are forgotten. @param {string} id @param {Sent} sent */
  remember(id, sent) {
    return this.#one(async () => {
      const index = (await this.#index()).filter((k) => k !== id)
      index.push(id)
      const dropped = index.splice(0, Math.max(0, index.length - SENDS_MAX))
      await this.store.set(sendKey(id), sent)
      await this.store.set(SENDS, index)
      for (const old of dropped) await this.store.delete(sendKey(old))
    })
  }

  /** The send's reply and notes, forgotten as they are given; `null` for one not remembered. @returns {Promise<Sent | null>} */
  take(id) {
    return this.#one(async () => {
      const entry = await this.store.get(sendKey(id))
      const index = await this.#index()
      if (index.includes(id)) await this.store.set(SENDS, index.filter((k) => k !== id))
      if (!entry) return null
      await this.store.delete(sendKey(id))
      const v = /** @type {any} */ (entry.value)
      return v && typeof v.key === 'string' && Array.isArray(v.sent) ? v : null
    })
  }

  async #index() {
    const v = (await this.store.get(SENDS))?.value
    return Array.isArray(v) ? v.filter((k) => typeof k === 'string') : []
  }

  /** Runs one change after the ones before it, whatever became of them. */
  #one(work) {
    const run = this.queue.then(work, work)
    this.queue = run.catch(() => {})
    return run
  }
}
