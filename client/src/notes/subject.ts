// What the person's notes for an agent are on. The store, the desk, the list and Send know it by these alone; an open
// file is one (files/notes/).

import type { AgentsSendParams, ProjectId, TerminalId } from '@agentloft/sdk/protocol.gen.ts'
import type { Notes } from './store.ts'

/** Where a note is, as the page that shows the subject tells it: plain values, the text it is on among them. */
export interface Place {
  readonly quote: string
}

export interface Subject<P extends Place = Place> {
  /** Its notes are kept under this in the browser's storage, and nothing else's are. */
  readonly key: string
  /** Its own name: `retry.ts`. */
  readonly name: string
  /** What it is, as in "On the whole file". */
  readonly kind: string
  /** What the empty fields say: of a note, and of the comment on the whole. */
  readonly hints: { readonly note: string; readonly whole: string }
  /** Whether what was kept is a place in it. */
  isPlace(x: unknown): x is P
  /** Below 0 when `a` comes first in its text. */
  order(a: P, b: P): number
  /** A place in words: `Line 6`. */
  at(place: P): string
  /** What an agent gets, and the line typed after it; null when there is nothing to send. */
  compose(notes: Notes<P>): { text: string; typed: string } | null
}

/** What the pane that shows a subject adds for a send. */
export interface SubjectPane {
  readonly project: ProjectId
  /** The tab it was opened from: the first one offered. */
  readonly from: TerminalId | undefined
  /** What the daemon is told they are on. */
  readonly on: Pick<AgentsSendParams, 'file' | 'placement'>
  /** Makes it ready for the agent; why nothing may go, when it is not. */
  before(): Promise<string | null>
  /** The agent has the notes, or they wait for it. `shown`: the subject is still on show. */
  after(shown: boolean): void
}
