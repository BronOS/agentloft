// Notes sent from this window that their agent has not taken yet. One it never takes gives its notes back to the file:
// they were gone from there once they were sent.

import type { AgentsOutcomeData } from '@agentloft/sdk/protocol.gen.ts'
import type { Session } from '../../session/session.ts'
import { dropWords, refuseWords, type SendOutcome } from '../../agents/SendPanel.tsx'
import { keepEarly, outcomeOf } from '../../agents/SendHost.tsx'
import { toast } from '../../ui/toast.tsx'
import { parts } from '../names.ts'
import type { FileNotes, NotesStore, Where } from './store.ts'

interface Waits {
  terminal: number
  title: string
  at: Where
  notes: FileNotes
  text: string
}

export class Waiting {
  readonly #session: Session
  readonly #store: NotesStore
  readonly #sends = new Map<string, Waits>()
  /** Outcomes that came before their send was known here. */
  readonly #early = new Map<string, SendOutcome>()

  constructor(session: Session, store: NotesStore) {
    this.#session = session
    this.#store = store
    let off: (() => void) | null = null
    const live = (c: Session['client']) => {
      off?.()
      off = c ? c.on('agents.outcome', (d) => this.#heard(d)) : null
      if (c) void this.#lookAgain()
    }
    session.onClient(live)
    live(session.client)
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
    if (o.kind === 'delivered' || o.kind === 'waiting') return
    this.#back(w, o.kind === 'dropped' ? dropWords(o.reason, w.title) : `${refuseWords(o.reason, w.text, w.title).head}.`)
  }

  #back(w: Waits, why: string): void {
    this.#store.back(w.at, w.notes)
    toast(`Not sent: ${why} Your notes are back on ${parts(w.at.path).name}`, { error: true })
  }

  /** After the connection was away its outcomes are not told again. A text that waits no more was taken or lost, and
   * nothing says which: its notes come back, for the person to see. */
  async #lookAgain(): Promise<void> {
    for (const terminal of new Set([...this.#sends.values()].map((w) => w.terminal))) {
      // oxlint-disable-next-line no-await-in-loop -- one or two, and each may end the next
      const queued = await this.#session.call('agents.queue', { terminal }).then(
        (r) => r.queued,
        () => null,
      )
      if (!this.#session.client) return
      for (const [send, w] of this.#sends) {
        if (w.terminal !== terminal || queued?.some((q) => q.send === send)) continue
        this.#sends.delete(send)
        this.#store.back(w.at, w.notes)
        toast(`The connection was away: agentloft can’t tell whether ${w.title} got your notes. They are back on ${parts(w.at.path).name}`, { error: true })
      }
    }
  }
}
