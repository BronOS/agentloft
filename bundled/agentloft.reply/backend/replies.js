// What the backend knows of the running agents and their latest replies, apart from the daemon: the button is shown
// only on an agent's terminal that has a reply, an open page is told when a newer turn's reply comes, a page is given
// only the reply of the terminal its view was opened for, and the pages of an agent that leaves (its tab closed) stay
// open with its last reply and notes, which the person can still send to another agent. While an agent works its adapter
// has no reply for the turn yet: the last finished one stays the latest, and so does the button.

// The ids are the SDK's (branded in its types); here they are only compared and handed back.
/**
 * @typedef {any} Id
 * @typedef {{ markdown: string, at: string, turnId: string }} Reply
 * @typedef {{ terminal: Id, project: Id, agent: string, label: string, status: string, model?: string, title?: string }} Agent
 * @typedef {{ id: string, replies: boolean }} Kind
 * @typedef {{
 *   latestReply(terminal: Id): Promise<Reply | null>,
 *   kinds?(): Promise<readonly Kind[]>,
 *   show(terminal: Id, on: boolean): void,
 *   post(terminal: Id, message: any): void,
 * }} Io
 */

/** An agent in a turn: the adapter's reply for it comes once the turn ends. */
const WORKING = new Set(['busy', 'needsYou'])
/** Replies given to a terminal's pages that are kept for their notes, at most. */
const TEXTS_MAX = 4

export class Replies {
  /** @param {Io} io */
  constructor(io) {
    this.io = io
    /** @type {Map<Id, Agent>} */
    this.agents = new Map()
    /** The time of the latest reply seen, by terminal, in ms: a later one is newer. @type {Map<Id, number>} */
    this.seen = new Map()
    /** Terminals the button shows on. @type {Set<Id>} */
    this.shown = new Set()
    /** Agents whose adapter keeps a reply. @type {Set<string>} */
    this.keeps = new Set()
    /** Every agent kind known, with a reply or not: an agent of another kind was approved later. @type {Set<string>} */
    this.kinds = new Set()
    /** The kinds being read again, while they are. @type {Promise<void> | undefined} */
    this.kindsRead = undefined
    /** Who waits for a terminal to be known, by terminal. @type {Map<Id, Set<(known: boolean) => void>>} */
    this.waiting = new Map()
    /** The terminal each open view was opened for, by placement. @type {Map<Id, Id>} */
    this.views = new Map()
    /**
     * The turn of the reply each window's page of a view was last given, by placement, then by window: two windows on
     * one view may show two replies. The key '' is a page with no window known. @type {Map<Id, Map<string, string>>}
     */
    this.given = new Map()
    /** The turn last given to any page of each view, by placement. @type {Map<Id, string>} */
    this.last = new Map()
    /** Agents that left while a view of theirs is open, by terminal, until its last view closes. @type {Map<Id, Agent>} */
    this.left = new Map()
    /**
     * The latest finished reply of each terminal, while its agent runs or a view of it is open: while the agent works,
     * and after it left, it is the one pages get. @type {Map<Id, Reply>}
     */
    this.kept = new Map()
    /**
     * The replies given to the pages of each terminal's views, by turn, the newest few: a page may still show one after
     * a newer came (the person was mid-note), and a note on it keeps its text. @type {Map<Id, Map<string, Reply>>}
     */
    this.texts = new Map()
  }

  /** A reply a page of the terminal was given, by its turn. @returns {Reply | undefined} */
  textOf(terminal, turnId) {
    return this.texts.get(terminal)?.get(turnId) ?? (this.kept.get(terminal)?.turnId === turnId ? this.kept.get(terminal) : undefined)
  }

  /** @param {readonly Kind[]} kinds */
  setKinds(kinds) {
    this.kinds = new Set(kinds.map((k) => k.id))
    this.keeps = new Set(kinds.filter((k) => k.replies).map((k) => k.id))
  }

  /** The agents running in one project now: reads the reply of each that is new or changed status. */
  async onAgents(project, /** @type {readonly Agent[]} */ list) {
    const now = new Set(list.map((a) => a.terminal))
    for (const [t, a] of this.agents) {
      if (a.project !== project || now.has(t)) continue
      this.agents.delete(t)
      this.seen.delete(t)
      this.#show(t, false)
      if ([...this.views.values()].includes(t)) this.left.set(t, a)
      else this.kept.delete(t)
    }
    // The map is brought up to date before anything is awaited: lists come one after another and are not awaited.
    const changed = []
    let unknown = false
    for (const a of list) {
      const before = this.agents.get(a.terminal)
      this.agents.set(a.terminal, a)
      const known = this.kinds.has(a.agent)
      // An agent of a kind not known yet (its adapter approved after the kinds were read) is read once they are.
      if (!known && (!before || before.agent !== a.agent || before.status !== a.status)) unknown = true
      if (!before || before.status !== a.status || !known) changed.push(a)
    }
    for (const a of list) this.#known(a.terminal)
    if (unknown) await this.#readKinds()
    await Promise.all(changed.filter((a) => this.keeps.has(a.agent)).map((a) => this.#read(a.terminal)))
  }

  /** Reads the kinds again; one read at a time, and a failed one keeps what was known. */
  #readKinds() {
    if (!this.io.kinds) return Promise.resolve()
    this.kindsRead ??= this.io
      .kinds()
      .then((k) => this.setKinds(k), () => {})
      .finally(() => (this.kindsRead = undefined))
    return this.kindsRead
  }

  /**
   * Resolves `true` once the terminal is a known agent, or `false` after `ms`. A press can be what started the
   * backend: the agents it watches come later, each project's first list as its own signal.
   * @returns {Promise<boolean>}
   */
  whenKnown(terminal, ms) {
    if (this.agents.has(terminal)) return Promise.resolve(true)
    return new Promise((resolve) => {
      const all = this.waiting.get(terminal) ?? new Set()
      this.waiting.set(terminal, all)
      const done = (known) => {
        clearTimeout(timer)
        all.delete(done)
        if (all.size === 0 && this.waiting.get(terminal) === all) this.waiting.delete(terminal)
        resolve(known)
      }
      const timer = setTimeout(() => done(false), ms)
      all.add(done)
    })
  }

  #known(terminal) {
    for (const done of [...(this.waiting.get(terminal) ?? [])]) done(true)
  }

  /** A view was opened for a terminal. */
  opened(placement, terminal) {
    this.views.set(placement, terminal)
  }

  closed(placement) {
    const t = this.views.get(placement)
    this.views.delete(placement)
    this.given.delete(placement)
    this.last.delete(placement)
    if (t !== undefined && ![...this.views.values()].includes(t)) {
      this.texts.delete(t)
      if (this.left.has(t)) {
        this.left.delete(t)
        this.kept.delete(t)
      }
    }
  }

  /** The agent of a terminal: running, or left with a view of it still open. */
  #agentOf(/** @type {Id} */ t) {
    return t === undefined ? undefined : (this.agents.get(t) ?? this.left.get(t))
  }

  /**
   * The reply a window's page of a view shows: the one it was last given, of the view's own terminal. Its notes are
   * that reply's, whatever the page names. With no window known, the reply last given to any of the view's pages.
   * @param {Id} placement @param {number} [client]
   * @returns {{ terminal: Id, project: Id, turnId: string, label: string, title?: string } | null}
   */
  shownAt(placement, client) {
    const t = this.views.get(placement)
    const a = this.#agentOf(t)
    const turnId = client === undefined ? this.last.get(placement) : this.given.get(placement)?.get(String(client))
    if (!a || turnId === undefined) return null
    return { terminal: t, project: a.project, turnId, label: a.label, ...(a.title ? { title: a.title } : {}) }
  }

  /**
   * What a page of the view at `placement`, in the window `client`, is given: the reply of its own terminal, read now.
   * A page can ask before its agent is known (the backend started again and the agents lists have not come): it waits
   * for it up to `waitMs`.
   * @param {Id} placement @param {number} [client] @param {number} [waitMs]
   */
  async forPage(placement, client, waitMs = 0) {
    const t = this.views.get(placement)
    if (t !== undefined && !this.#agentOf(t) && waitMs > 0) await this.whenKnown(t, waitMs)
    const a = this.#agentOf(t)
    if (t === undefined || !a) return { reply: null, label: null }
    // An agent that left has no reply to read: its pages keep the one they were given.
    const gone = this.left.has(t)
    const reply = gone ? (this.kept.get(t) ?? null) : this.#latest(t, await this.io.latestReply(t))
    const byWindow = this.given.get(placement) ?? new Map()
    this.given.set(placement, byWindow)
    if (reply) {
      byWindow.set(String(client ?? ''), reply.turnId)
      this.last.set(placement, reply.turnId)
      this.#given(t, reply)
    } else {
      byWindow.delete(String(client ?? ''))
      this.last.delete(placement)
    }
    if (gone) return { reply, label: a.label }
    if (reply) this.#later(t, reply)
    this.#show(t, !!reply)
    return { reply, label: a.label }
  }

  async #read(terminal) {
    let reply
    try {
      reply = await this.io.latestReply(terminal)
    } catch {
      return
    }
    const had = this.seen.has(terminal)
    reply = this.#latest(terminal, reply)
    this.#show(terminal, !!reply)
    // Only a reply later than any seen is newer: a retried hook can bring an older one back under a new turn id.
    if (reply && this.#later(terminal, reply) && had) {
      this.io.post(terminal, { newer: { at: reply.at, turnId: reply.turnId } })
    }
  }

  /**
   * The terminal's latest finished reply, given what its adapter answered now: none while its agent works is the last
   * one still; none once it waits again (a turn cut short) is none.
   * @param {Id} terminal @param {Reply | null} reply @returns {Reply | null}
   */
  #latest(terminal, reply) {
    if (reply) this.kept.set(terminal, reply)
    else if (WORKING.has(this.agents.get(terminal)?.status ?? '')) return this.kept.get(terminal) ?? null
    else if (!this.left.has(terminal)) this.kept.delete(terminal)
    return reply
  }

  /** The turn of the terminal's latest finished reply, when one is known. @returns {string | undefined} */
  latestTurn(terminal) {
    return this.kept.get(terminal)?.turnId
  }

  /** A reply given to a page of terminal `t`, among the newest few kept: a note on it keeps its text. */
  #given(t, reply) {
    const texts = this.texts.get(t) ?? new Map()
    this.texts.set(t, texts)
    texts.delete(reply.turnId)
    texts.set(reply.turnId, reply)
    for (const old of texts.keys()) if (texts.size > TEXTS_MAX) texts.delete(old)
  }

  /**
   * Gives a window's page of a view an earlier reply of the view's own terminal, by its turn: the notes it shows are
   * that reply's from now on. `reply`: its text, when kept, which a note added on it then keeps again. Null for a
   * placement with no agent.
   * @param {Id} placement @param {number | undefined} client @param {string} turnId @param {Reply | null} [reply]
   */
  give(placement, client, turnId, reply = null) {
    const at = this.at(placement)
    if (!at) return null
    if (reply) this.#given(at.terminal, reply)
    const byWindow = this.given.get(placement) ?? new Map()
    this.given.set(placement, byWindow)
    byWindow.set(String(client ?? ''), turnId)
    this.last.set(placement, turnId)
    return at
  }

  /** The terminal a view was opened for, with its agent's project and label; null with no agent known. */
  at(placement) {
    const t = this.views.get(placement)
    const a = this.#agentOf(t)
    return t === undefined || !a ? null : { terminal: t, project: a.project, label: a.label }
  }

  /** Records the reply's time when it is later than the latest seen; says whether it was. */
  #later(terminal, /** @type {Reply} */ reply) {
    const at = Date.parse(reply.at)
    if (!Number.isFinite(at) || at <= (this.seen.get(terminal) ?? -Infinity)) return false
    this.seen.set(terminal, at)
    return true
  }

  #show(terminal, on) {
    if (this.shown.has(terminal) === on) return
    if (on) this.shown.add(terminal)
    else this.shown.delete(terminal)
    this.io.show(terminal, on)
  }
}
