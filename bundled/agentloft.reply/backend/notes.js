// The notes on each reply, in the project's store: one key a reply (`notes:<terminal>:<turnId>`), and an index of
// those keys, the one written to longest ago first, so the oldest go first past the cap. A noted reply's own text is
// kept beside its notes (`reply:<terminal>:<turnId>`) for as long as it has any: once a newer reply came, the person can
// still go back to it and send them. Each project's changes run one at a time, so notes added at once are all kept.
import { fail } from './errors.js'

/** @typedef {{ quote?: string, pos?: number, text: string, at: string }} Note */
/** @typedef {{ markdown: string, at: string, turnId: string }} Reply */
/**
 * The calls of a project's store this needs.
 * @typedef {{
 *   get(key: string): Promise<{ value: unknown } | null>,
 *   set(key: string, value: any): Promise<unknown>,
 *   delete(key: string): Promise<void>,
 * }} Store
 */

/** Characters a note (and the passage it quotes) may have. */
export const NOTE_MAX = 4000
/** Notes on one reply. */
export const NOTES_MAX = 100
/** Replies with notes in one project. */
export const KEYS_MAX = 200
export const INDEX = 'notes-index'

/**
 * A note's text as the send gate takes it: a CR or CR LF a newline, then no control character but tab and newline. A
 * terminal's colour or cursor sequence (ESC [ …, or its one-character CSI) goes whole first, so none of it is left to
 * reach the agent; any other control goes alone. A page is not trusted, and one control in a note would get every send
 * of the reply's notes refused.
 */
const clean = (s) =>
  s
    .replace(/\r\n?/g, '\n')
    .replace(/(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]/g, '')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '')

/** Whether two notes are one: the same time, text and quote. */
const same = (/** @type {Partial<Note>} */ a, /** @type {Partial<Note>} */ b) =>
  a.at === b.at && a.text === b.text && (a.quote ?? '') === (b.quote ?? '')

/** The key of one reply's notes. */
export const noteKey = (terminal, turnId) => `notes:${terminal}:${turnId}`
/** The key of a noted reply's own text, beside its notes'. */
const replyKey = (key) => `reply:${key.slice('notes:'.length)}`

export class Notes {
  /** @param {(project: any) => Store} store @param {() => string} [now] */
  constructor(store, now = () => new Date().toISOString()) {
    this.store = store
    this.now = now
    /** The last change queued in each project. @type {Map<any, Promise<unknown>>} */
    this.queues = new Map()
  }

  /** @returns {Promise<Note[]>} */
  get(project, key) {
    return this.#one(project, () => this.#read(this.store(project), key))
  }

  /** A noted reply's text, while it has notes. @returns {Promise<Reply | null>} */
  reply(project, key) {
    return this.#one(project, async () => {
      const v = /** @type {any} */ ((await this.store(project).get(replyKey(key)))?.value)
      return v && typeof v.markdown === 'string' && typeof v.at === 'string' && typeof v.turnId === 'string' ? v : null
    })
  }

  /**
   * The replies of a terminal that have notes, but the one under `except`: their turn, their time (the first note's,
   * when the reply's own was not kept), how many notes, and whether the reply's text was kept to go back to. The newest
   * first.
   * @returns {Promise<{ turnId: string, at: string, count: number, kept: boolean }[]>}
   */
  earlier(project, terminal, except) {
    return this.#one(project, async () => {
      const s = this.store(project)
      const prefix = noteKey(terminal, '')
      const index = (await s.get(INDEX))?.value
      const keys = Array.isArray(index) ? index.filter((k) => typeof k === 'string' && k.startsWith(prefix) && k !== except) : []
      const out = []
      for (const k of keys) {
        const list = await this.#read(s, k)
        if (!list.length) continue
        const r = /** @type {any} */ ((await s.get(replyKey(k)))?.value)
        const kept = typeof r?.at === 'string'
        out.push({ turnId: k.slice(prefix.length), at: kept ? r.at : list[0].at, count: list.length, kept })
      }
      return out.sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
    })
  }

  /**
   * `pos`: where the passage was selected in the reply, so its mark goes there and not on an earlier match. `reply`: the
   * reply noted, kept beside its notes.
   * @param {{ quote?: unknown, pos?: unknown, text?: unknown }} note @param {Reply} [reply] @returns {Promise<Note[]>}
   */
  add(project, key, note, reply) {
    const text = typeof note?.text === 'string' ? clean(note.text).trim() : null
    if (text === null) return Promise.reject(fail('badParams', 'A note is text.'))
    if (!text) return Promise.reject(fail('badParams', 'The note is empty.'))
    if (note.quote !== undefined && typeof note.quote !== 'string') {
      return Promise.reject(fail('badParams', 'A quote is text.'))
    }
    const quote = note.quote === undefined ? '' : clean(note.quote).trim()
    const pos = note.pos
    if (pos !== undefined && !(Number.isSafeInteger(pos) && pos >= 0)) {
      return Promise.reject(fail('badParams', 'Where a passage starts is a whole number.'))
    }
    if (text.length > NOTE_MAX) {
      return Promise.reject(fail('limited', `A note is at most 4,000 characters; this one has ${text.length}.`))
    }
    if (quote.length > NOTE_MAX) {
      return Promise.reject(fail('limited', 'A noted passage is at most 4,000 characters: select a shorter one.'))
    }
    return this.#one(project, async () => {
      const s = this.store(project)
      const list = await this.#read(s, key)
      if (list.length >= NOTES_MAX) throw fail('limited', 'A reply takes at most 100 notes: send or remove some first.')
      const next = [...list, { ...(quote ? { quote } : {}), ...(quote && pos !== undefined ? { pos } : {}), text, at: this.now() }]
      await this.#write(s, key, next)
      // A reply past what one value takes is not kept: its notes still are, and the time of the first stands for it.
      if (reply && !(await s.get(replyKey(key)))) {
        await s.set(replyKey(key), { markdown: reply.markdown, at: reply.at, turnId: reply.turnId }).catch(() => {})
      }
      return next
    })
  }

  /**
   * Removes one note, named by what it is (its time, text and quote), never by its place: another window may have
   * changed the list. One already gone leaves the rest as they are.
   * @param {unknown} named @returns {Promise<Note[]>}
   */
  remove(project, key, named) {
    const note = /** @type {{ at?: unknown, text?: unknown, quote?: unknown } | null} */ (named)
    if (typeof note?.at !== 'string' || typeof note.text !== 'string') {
      return Promise.reject(fail('badParams', 'A note is named by its time and text.'))
    }
    return this.#one(project, async () => {
      const s = this.store(project)
      const list = await this.#read(s, key)
      const i = list.findIndex((n) => same(n, note))
      if (i < 0) return list
      const next = list.filter((_, j) => j !== i)
      await this.#write(s, key, next)
      return next
    })
  }

  /**
   * Drops the notes a send carried, each once, and keeps the rest: ones added while it waited, and a note written
   * again since, which has its own time.
   * @param {readonly Note[]} sent @returns {Promise<Note[]>}
   */
  drop(project, key, sent) {
    return this.#one(project, async () => {
      const s = this.store(project)
      const gone = [...sent]
      const next = (await this.#read(s, key)).filter((n) => {
        const i = gone.findIndex((g) => same(g, n))
        if (i < 0) return true
        gone.splice(i, 1)
        return false
      })
      await this.#write(s, key, next)
      return next
    })
  }

  /** Runs one change in a project after the ones before it, whatever became of them. */
  #one(project, work) {
    const run = (this.queues.get(project) ?? Promise.resolve()).then(work, work)
    const settled = run.catch(() => {})
    this.queues.set(project, settled)
    void settled.then(() => this.queues.get(project) === settled && this.queues.delete(project))
    return run
  }

  /** @param {Store} s @returns {Promise<Note[]>} */
  async #read(s, key) {
    const v = (await s.get(key))?.value
    return Array.isArray(v) ? v.filter((n) => n && typeof n.text === 'string') : []
  }

  /** Writes a reply's notes (none: deletes the key) and keeps the index, dropping the oldest past the cap. */
  async #write(s, key, list) {
    const entry = await s.get(INDEX)
    const index = Array.isArray(entry?.value) ? entry.value.filter((k) => typeof k === 'string' && k !== key) : []
    if (list.length === 0) {
      await s.delete(key)
      await s.delete(replyKey(key))
      if (entry) await s.set(INDEX, index)
      return
    }
    index.push(key)
    const dropped = index.splice(0, Math.max(0, index.length - KEYS_MAX))
    await s.set(key, list)
    await s.set(INDEX, index)
    for (const k of dropped) {
      await s.delete(k)
      await s.delete(replyKey(k))
    }
  }
}
