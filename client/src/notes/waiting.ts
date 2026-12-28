// Notes sent from this window that their agent has not taken yet. One it never takes gives its notes back to their subject:
// they were gone from there once they were sent.

import type { AgentsOutcomeData, AgentsQueueResult } from '@agentloft/sdk/protocol.gen.ts'
import type { Session } from '../session/session.ts'
import { dropWords, refuseWords, type SendOutcome } from '../agents/SendPanel.tsx'
import { keepEarly, outcomeOf } from '../agents/SendHost.tsx'
import { toast } from '../ui/toast.tsx'
import { count, type Notes, type NotesStore } from './store.ts'
import type { Subject } from './subject.ts'

/** How long a send may be on its way from the queue to its outcome, in milliseconds. */
const SETTLES_MS = 500

interface Waits {
  terminal: number
  title: string
  /** The subject by the name it has now. */
  on: () => Subject
  notes: Notes
  text: string
}

export class Waiting {
  readonly #session: Session
  readonly #store: NotesStore
  readonly #sends = new Map<string, Waits>()
  /** Outcomes that came before their send was known here. */
  readonly #early = new Map<string, SendOutcome>()
  /** Those that a connection before this one sent, which the daemon tells no outcome any more, with how many texts waited
   * for their agent when it was last asked. */
  readonly #away = new Map<string, number | null>()

  #looking = false

  constructor(session: Session, store: NotesStore) {
    this.#session = session
    this.#store = store
    let off: (() => void) | null = null
    const live = (c: Session['client']) => {
      off?.()
      off = c ? c.on('agents.outcome', (d) => this.#heard(d)) : null
      if (c) void this.#lookAgain()
    }
    session.onClient((c) => {
      if (c) for (const send of this.#sends.keys()) this.#away.set(send, null)
      live(c)
    })
    live(session.client)
    // One of those has gone in, or never will, once fewer or more texts wait for its agent.
    session.subscribe(() => {
      if ([...this.#away].some(([send, n]) => n !== null && n !== this.#queued(this.#sends.get(send)?.terminal))) void this.#lookAgain()
    })
  }

  /** How many texts wait for a terminal's agent, as the window has it. */
  #queued(terminal: number | undefined): number {
    const tabs = Object.values(this.#session.getView().model?.tabs ?? {}).flat()
    return tabs.find((t) => t.terminal === terminal)?.agent?.queued ?? 0
  }

  /** What became of a send so far, and it is no longer looked for. */
  early(send: string): SendOutcome | null {
    const got = this.#early.get(send) ?? null
    this.#early.delete(send)
    return got
  }

  add(send: string, w: Waits): void {
    this.#sends.set(send, w)
    const got = this.early(send)
    if (got) this.#ended(send, got)
  }

  #heard(d: AgentsOutcomeData): void {
    if (this.#sends.has(d.send)) this.#ended(d.send, outcomeOf(d))
    else keepEarly(this.#early, d.send, outcomeOf(d))
  }

  #ended(send: string, o: SendOutcome): void {
    const w = this.#sends.get(send)
    if (!w) return
    this.#sends.delete(send)
    this.#away.delete(send)
    if (o.kind === 'delivered' || o.kind === 'waiting') return
    this.#back(w, o.kind === 'dropped' ? dropWords(o.reason, w.title) : `${refuseWords(o.reason, w.text, w.title).head}.`)
  }

  #back(w: Waits, why: string): void {
    const on = w.on()
    this.#store.back(on, w.notes)
    toast(`Not sent: ${why}${count(w.notes) ? ` Your notes are back on ${on.name}` : ''}`, { error: true })
  }

  /** After the connection was away its outcomes are not told again: the daemon is asked. One it does not know (it started
   * anew) was taken or lost, and nothing says which: its notes come back, for the person to see. */
  async #lookAgain(): Promise<void> {
    if (this.#looking) return
    this.#looking = true
    try {
      for (const terminal of new Set([...this.#away.keys()].map((send) => this.#sends.get(send)!.terminal))) {
        const waited = this.#queued(terminal)
        // oxlint-disable-next-line no-await-in-loop -- one or two, and each may end the next
        const got = await this.#ask(terminal)
        if (!this.#session.client) return
        const lost: string[] = []
        for (const send of this.#away.keys()) {
          if (this.#sends.get(send)!.terminal !== terminal) continue
          const o = got?.settled.find((d) => d.send === send)
          if (o) this.#ended(send, outcomeOf(o))
          else if (got?.queued.some((q) => q.send === send)) this.#away.set(send, waited)
          else lost.push(send)
        }
        // Between the queue and its outcome a send is in neither for a moment.
        // oxlint-disable-next-line no-await-in-loop
        if (lost.length) await this.#lost(terminal, lost)
      }
    } finally {
      this.#looking = false
    }
  }

  #ask(terminal: number): Promise<AgentsQueueResult | null> {
    return this.#session.call('agents.queue', { terminal }).catch(() => null)
  }

  async #lost(terminal: number, sends: readonly string[]): Promise<void> {
    await new Promise((r) => setTimeout(r, SETTLES_MS))
    const got = await this.#ask(terminal)
    if (!this.#session.client) return
    for (const send of sends) {
      const w = this.#sends.get(send)
      if (!w) continue
      const o = got?.settled.find((d) => d.send === send)
      if (o) {
        this.#ended(send, outcomeOf(o))
        continue
      }
      this.#sends.delete(send)
      this.#away.delete(send)
      const on = w.on()
      this.#store.back(on, w.notes)
      const mine = count(w.notes) > 0
      toast(`The connection was away: agentloft can’t tell whether ${w.title} got ${mine ? `your notes. They are back on ${on.name}` : `the ${on.kind}`}`, { error: true })
    }
  }
}
