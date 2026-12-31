// "Send to agent" in words: where a text can go, and what became of it. Apart from the panel (SendPanel.tsx), which is fetched
// when it is first shown.

import type { DropReason, SendRefusal } from '@agentloft/sdk/protocol.gen.ts'
import type { StatusName } from '../ui/kit.tsx'

/** An agent tab the text can go to. */
export interface SendTarget {
  terminal: number
  title: string
  mark: string
  model?: string | null
  status: StatusName
  /** What the tab says holds its texts (`waitingForDraft`: the person's own typing; `waitingForTurn`: the turn they just started). */
  why?: string | null
}

/** Two tabs of one name (two Codex tabs, say) get a number each, in the order they opened; null for a name alone. */
export function nthOf(targets: readonly SendTarget[], x: SendTarget): number | null {
  const same = targets.filter((y) => y.title === x.title)
  return same.length > 1 ? same.filter((y) => y.terminal <= x.terminal).length : null
}

/** A tab as the picker names it, its number included, for every word that says where a text goes. */
export function nameOf(targets: readonly SendTarget[], x: SendTarget): string {
  const n = nthOf(targets, x)
  return n === null ? x.title : `${x.title} ${n}`
}

/** An agent a new tab can start for the text, with its models ("Default" first). */
export interface SendKind {
  agent: string
  label: string
  mark: string
  models: readonly { id: string; label: string }[]
}

/** A new tab to send to: its agent, and a model only when one other than the default is chosen. */
export type NewTab = { agent: string; model?: string }

/** What became of a sent text, as the daemon tells it. Reasons are open: one this window does not know still reads. */
export type SendOutcome =
  | { kind: 'waiting' }
  | { kind: 'delivered'; at: Date }
  | { kind: 'dropped'; reason: string }
  | { kind: 'refused'; reason: string }

/** An agent that has ended, or whose plugin cannot say what it does, cannot take a text. */
export const canTake = (s: StatusName): boolean => s !== 'exited' && s !== 'unknown'

/** Every reason the daemon names has words here: a reason added or renamed there fails to compile. */
const DROPS = { closed: 1, cleared: 1, cancelled: 1, adapterOff: 1, senderGone: 1 } as const satisfies Record<DropReason, 1>
const REFUSALS = { prefix: 1, control: 1, limited: 1, notAnAgent: 1 } as const satisfies Record<SendRefusal, 1>
void DROPS
void REFUSALS

/** Whether the person holds the tab's texts: their draft, or the turn they just started. */
export const heldByPerson = (t: SendTarget): boolean => t.why === 'waitingForDraft' || t.why === 'waitingForTurn'

export function dropWords(reason: string, title: string): string {
  switch (reason as DropReason) {
    case 'closed':
      return `${title} closed before it was waiting.`
    case 'cleared':
      return 'You chose Don’t send them.'
    case 'cancelled':
      return 'You chose Don’t send.'
    case 'adapterOff':
      return `The plugin of ${title} was turned off here.`
    case 'senderGone':
      return 'The plugin that asked was turned off.'
    default:
      return 'It was not sent.'
  }
}

export function refuseWords(reason: string, text: string, title: string): { head: string; why: string } {
  switch (reason as SendRefusal) {
    case 'prefix': {
      const first = [...text.trimStart()][0] ?? ''
      return { head: `Refused: the text starts with “${first}”`, why: `${title} would run it as a command, so agentloft does not send it.` }
    }
    case 'control':
      return { head: 'Refused: the text holds control characters', why: `${title} would read them as keys, so agentloft does not send it.` }
    case 'limited':
      return { head: 'Refused: too much at once', why: `The text is too long, or too many texts wait for ${title} already.` }
    case 'notAnAgent':
      return { head: 'Refused: not an agent here', why: `${title} is no agent agentloft can send to.` }
    default:
      return { head: 'Refused', why: 'agentloft did not send it.' }
  }
}
