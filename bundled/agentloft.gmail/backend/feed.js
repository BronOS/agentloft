// The list as Inbox gets it: pages of it, and events for what changed (docs/plugins/inbox-feed.md). It knows nothing of Gmail.
//
// Each change gives the list a new number. For each project it remembers the number its readers were last told and the ids that
// changed since; what is sent is always the item as it is now. So changes that wait become one, and nothing is told twice or
// too late. What could not be sent, whatever the reason, ends in a `sync`: the reader takes the list again.

import { Latch } from './limit.js'

export const PAGE = 200
const MOST = 1_000
/** More than this at once is said as `sync`. */
const MOST_CHANGED = 100
/** agentloft lets a plugin send 50 events a second to all projects together; the rest is room. */
const A_SECOND = 40
/** After an event that did not go, for no reason that says when. */
const AGAIN_MS = 1_000
const AGAIN_MAX_MS = 60_000

const newestFirst = (a, b) => (a.time < b.time ? 1 : a.time > b.time ? -1 : a.id < b.id ? -1 : 1)

export class Feed {
  #items = []
  /** The items as JSON, by id, to see what changed. */
  #said = new Map()
  #list
  #state
  /** By project: { was, ids, sync, notBefore, failed }. */
  #projects = new Map()
  #latch
  #sent = []
  #o

  /**
   * @param {{ emit: (project: string, event: string, data: object) => Promise<void>, time: import('./limit.js').Time,
   *   state: { state: string, text: string, at: string | null, why?: string } }} o
   */
  constructor(o) {
    this.#o = o
    this.#latch = new Latch(o.time)
    this.#state = o.state
    this.#list = o.time.now()
  }

  get state() {
    return this.#state
  }

  get size() {
    return this.#items.length
  }

  /** The number of the list as it was when it was kept: the next one is above it. */
  after(list) {
    if (Number.isSafeInteger(list) && list > this.#list) this.#list = list
  }

  get list() {
    return this.#list
  }

  /** The whole list, as it is now. Only what differs is told. */
  set(items) {
    const now = items.toSorted(newestFirst).slice(0, MOST)
    const said = new Map(now.map((i) => [i.id, JSON.stringify(i)]))
    const changed = [...said].flatMap(([id, json]) => (this.#said.get(id) === json ? [] : [id]))
    for (const id of this.#said.keys()) if (!said.has(id)) changed.push(id)
    if (!changed.length) return
    this.#items = now
    this.#said = said
    // Two on: what is gone is told first, and has the number between. Never below the time, so that a list that was not kept
    // is not taken for an earlier one.
    this.#list = Math.max(this.#list + 2, this.#o.time.now())
    for (const p of this.#projects.values()) for (const id of changed) p.ids.add(id)
    this.#latch.wake()
  }

  /** How it stands. Only the time of the data is no news. */
  tell(state) {
    const { at: _, ...was } = this.#state
    const { at: __, ...now } = state
    this.#state = state
    if (JSON.stringify(was) !== JSON.stringify(now)) this.sync()
  }

  /** Has every reader take the list again. */
  sync() {
    for (const p of this.#projects.values()) p.sync = true
    this.#latch.wake()
  }

  /** Where the plugin is on. A project that is new is told that there is a list. */
  on(ids) {
    for (const id of this.#projects.keys()) if (!ids.includes(id)) this.#projects.delete(id)
    for (const id of ids) {
      if (!this.#projects.has(id)) this.#projects.set(id, { was: this.#list, ids: new Set(), sync: true, notBefore: 0, failed: 0 })
    }
    this.#latch.wake()
  }

  /** A page: the first, or the one `after` names. When the list changed since, the first of the new one. */
  page(after) {
    const [, list, from] = /^(\d{1,16})\.(\d{1,4})$/.exec(after ?? '') ?? []
    const start = Number(list) === this.#list ? Number(from) : 0
    const end = start + PAGE
    return {
      list: this.#list,
      total: this.#items.length,
      items: this.#items.slice(start, end),
      ...(end < this.#items.length ? { next: `${this.#list}.${end}` } : {}),
      state: this.#state,
    }
  }

  /** Tells what there is to tell, for as long as the plugin runs. */
  async run() {
    for (;;) {
      const behind = [...this.#projects].filter(([, p]) => p.sync || p.ids.size)
      const now = this.#o.time.steady()
      const due = behind.filter(([, p]) => p.notBefore <= now)
      // A project that went off meanwhile is not told.
      for (const [id, p] of due) if (this.#projects.get(id) === p) await this.#tell(id, p)
      // `min` of nothing is Infinity: until there is something to tell.
      if (!due.length) await this.#latch.wait(Math.min(...behind.map(([, p]) => p.notBefore - now)))
    }
  }

  /** @returns {Promise<void>} never rejects */
  async #tell(id, p) {
    await this.#room()
    // Read in one go: what changes from here on is told next time.
    const { was, ids, sync } = p
    const list = this.#list
    const changed = this.#items.filter((i) => ids.has(i.id))
    const gone = [...ids].filter((x) => !this.#said.has(x))
    Object.assign(p, { was: list, ids: new Set(), sync: false })
    try {
      if (sync || ids.size > MOST_CHANGED) await this.#emit(id, 'sync', { list, state: this.#state })
      else {
        if (gone.length) await this.#emit(id, 'gone', { was, list: changed.length ? list - 1 : list, ids: gone })
        if (changed.length) await this.#emit(id, 'items', { was: gone.length ? list - 1 : was, list, items: changed })
      }
      p.failed = 0
    } catch (e) {
      p.sync = true
      p.notBefore = this.#o.time.steady() + Math.max(e?.retryMs ?? 0, Math.min(AGAIN_MS * 2 ** p.failed, AGAIN_MAX_MS))
      p.failed = Math.min(p.failed + 1, 10)
    }
  }

  async #emit(project, event, data) {
    this.#sent.push(this.#o.time.steady())
    await this.#o.emit(project, event, data)
  }

  async #room() {
    for (;;) {
      const now = this.#o.time.steady()
      this.#sent = this.#sent.filter((at) => now - at < 1000)
      if (this.#sent.length < A_SECOND) return
      await new Promise((go) => this.#o.time.after(1000 - (now - this.#sent[0]), go))
    }
  }
}
