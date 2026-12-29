// What the person's notes for an agent are on. The store, the desk, the list and Send know it by these alone; an open
// file is one (files/notes/).

import type { AgentsSendParams, ProjectId, TerminalId } from '@agentloft/sdk/protocol.gen.ts'
import type { NewTab } from '../agents/SendPanel.tsx'
import type { Notes } from './store.ts'

/** Where a note is, as the page that shows the subject tells it: plain values, the text it is on among them. */
export interface Place {
  readonly quote: string
}

/** The subject's own text, for one whose notes do not go without it: other people's words, title and all. */
export interface Item {
  readonly title: string
  readonly text: string
  /** The text was longer. */
  readonly cut: boolean
  /** Stands in the two lines around it in what is sent: new for each send, and nowhere in the item. */
  readonly mark: string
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
  /** A note keeps the words it was written on, whatever the page says of them later: the page tells other people's text. */
  readonly fixed?: true
  /** Whether what was kept is a place in it. */
  isPlace(x: unknown): x is P
  /** Below 0 when `a` comes first in its text. */
  order(a: P, b: P): number
  /** A place in words: `Line 6`; '' when it has none. */
  at(place: P): string
  /** What an agent gets, and the line typed after it; null when there is nothing to send. `item`: with a pane that has one. */
  compose(notes: Notes<P>, item: Item | null): { text: string; typed: string } | null
}

/** What the pane that shows a subject adds for a send. */
export interface SubjectPane {
  readonly project: ProjectId
  /** The tab it was opened from: the first one offered. */
  readonly from: TerminalId | undefined
  /** Without a pick of the person's it goes to a new tab of this agent, not to an open one. */
  readonly newTab?: NewTab | undefined
  /** The subject's own text goes with the notes, or alone: `get` asks for it, or answers why there is none. */
  readonly item?: { readonly by: string; get(): Promise<Item | { no: string }> }
  /** What the daemon is told they are on. */
  readonly on: Pick<AgentsSendParams, 'file' | 'placement'>
  /** Makes it ready for the agent; why nothing may go, when it is not. */
  before(): Promise<string | null>
  /** The agent has the notes, or they wait for it. `shown`: the subject is still on show. */
  after(shown: boolean): void
}
