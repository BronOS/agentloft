// What the backend knows of the running agents and their latest replies, apart from the daemon: the button is shown
// only on an agent's terminal that has a reply, an open page is told when a newer turn's reply comes, a page is given
// only the reply of the terminal its view was opened for, and the pages of an agent that leaves (its tab closed) close
// with it.

// The ids are the SDK's (branded in its types); here they are only compared and handed back.
/**
 * @typedef {any} Id
 * @typedef {{ markdown: string, at: string, turnId: string }} Reply
 * @typedef {{ terminal: Id, project: Id, agent: string, label: string, status: string, model?: string }} Agent
 * @typedef {{
 *   latestReply(terminal: Id): Promise<Reply | null>,
 *   show(terminal: Id, on: boolean): void,
 *   post(terminal: Id, message: any): void,
 *   close(placement: Id): void,
 * }} Io
 */

export class Replies {
  /** @param {Io} io */
  constructor(io) {
    this.io = io
    /** @type {Map<Id, Agent>} */
    this.agents = new Map()
    /** The last reply read, by terminal: its turn, or null for none. @type {Map<Id, string | null>} */
    this.turns = new Map()
    /** Terminals the button shows on. @type {Set<Id>} */
    this.shown = new Set()
    /** Agents whose adapter keeps a reply. @type {Set<string>} */
    this.keeps = new Set()
    /** The terminal each open view was opened for, by placement. @type {Map<Id, Id>} */
    this.views = new Map()
  }

  /** @param {readonly { id: string, replies: boolean }[]} kinds */
  setKinds(kinds) {
    this.keeps = new Set(kinds.filter((k) => k.replies).map((k) => k.id))
  }

  /** The agents running in one project now: reads the reply of each that is new or changed status. */
  async onAgents(project, /** @type {readonly Agent[]} */ list) {
    const now = new Set(list.map((a) => a.terminal))
    for (const [t, a] of this.agents) {
      if (a.project !== project || now.has(t)) continue
      this.agents.delete(t)
      this.turns.delete(t)
      this.#show(t, false)
      for (const [placement, of] of this.views) if (of === t) this.io.close(placement)
    }
    const reads = []
    for (const a of list) {
      const before = this.agents.get(a.terminal)
      this.agents.set(a.terminal, a)
      if (!this.keeps.has(a.agent)) continue
      if (before && before.status === a.status) continue
      reads.push(this.#read(a.terminal))
    }
    await Promise.all(reads)
  }

  /** A view was opened for a terminal. */
  opened(placement, terminal) {
    this.views.set(placement, terminal)
  }

  closed(placement) {
    this.views.delete(placement)
  }

  /** What a page of the view at `placement` is given: the reply of its own terminal, read now. */
  async forPage(placement) {
    const t = this.views.get(placement)
    const a = t === undefined ? undefined : this.agents.get(t)
    if (t === undefined || !a) return { reply: null, label: null }
    const reply = await this.io.latestReply(t)
    this.turns.set(t, reply?.turnId ?? null)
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
    const had = this.turns.get(terminal)
    this.turns.set(terminal, reply?.turnId ?? null)
    this.#show(terminal, !!reply)
    if (reply && had && had !== reply.turnId) this.io.post(terminal, { newer: { at: reply.at, turnId: reply.turnId } })
  }

  #show(terminal, on) {
    if (this.shown.has(terminal) === on) return
    if (on) this.shown.add(terminal)
    else this.shown.delete(terminal)
    this.io.show(terminal, on)
  }
}
