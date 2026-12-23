// The notices above an agent's terminal, never over it: why its status is what it is, and the way out. The daemon
// says why (a reason name); the words are the window's. A reason this window does not know shows nothing: the status
// mark still says it. They are quiet: a screen reader hears only "needs you", from the window's one live region.

import type { AgentNote } from '@agentloft/sdk/protocol.gen.ts'
import type { ReactNode } from 'react'
import { Notice, type NoticeAction, type Tone } from '../ui/kit.tsx'
import type { IconName } from '../ui/icons.ts'
import './agents.css'

/** A text waiting for the agent, as the owner's queue lists it. */
export interface QueuedText {
  send: string
  from: { plugin: string; name: string } | 'you' | 'room'
  preview: string
}

export interface NoteActs {
  restartPlugin: () => void
  turnOn: () => void
  showLog: () => void
  checkSetup: () => void
  findPlugin: () => void
  clearQueue: () => void
  /** Start a new session in this tab. */
  fresh: () => void
  /** Run it again, resuming its session when it has one. */
  resume: () => void
}

export interface AgentNotesProps {
  /** The tab's title. */
  title: string
  /** The agent's name, "Claude Code". */
  agent: string
  project: string
  why: string | null
  queued: number
  /** The waiting texts, once asked for; null until then. */
  queue: readonly QueuedText[] | null
  /** The tab's run had a session, so a new one can be started; with a failed resume it is the first way out. */
  freshOffer: boolean
  /** The run's exit code, once it exited with one. */
  code?: number | null
  acts: NoteActs
}

interface Note {
  tone: Tone
  icon?: IconName
  title: string
  text: ReactNode
  actions?: NoticeAction[]
}

/** Every reason the daemon names has a notice here (waiting for a draft is said with the queue): a reason added or
 * renamed there fails to compile. */
const NOTES = { noAdapter: 1, adapterOff: 1, adapterRestarting: 1, adapterFailed: 1, replaying: 1, noStatusYet: 1, resuming: 1, resumeFailed: 1, noSession: 1, startFailed: 1, guestStarted: 1, waitingForDraft: 1, waitingForTurn: 1, deliveryNotStarted: 1 } as const satisfies Record<AgentNote, 1>
void NOTES

function why(p: AgentNotesProps): Note | null {
  const A = p.agent
  const T = p.title
  const a = p.acts
  // A new session on offer with no reason is any ended run's (a clean exit too): the tab's exit notice offers it.
  switch (p.why as AgentNote | null) {
    case 'noAdapter':
      return { tone: 'warn', title: `No plugin runs ${A} here`, text: `${T} keeps running, but agentloft cannot tell what it is doing and sends it nothing.`, actions: [{ label: 'Find it in Plugins', onClick: a.findPlugin }] }
    case 'adapterOff':
      return { tone: 'off', title: `The ${A} plugin is off in ${p.project}`, text: `${T} keeps running, but agentloft cannot tell what it is doing and sends it nothing.`, actions: [{ label: `Turn ${A} on here`, primary: true, onClick: a.turnOn }] }
    case 'replaying':
      return { tone: 'info', icon: 'refresh', title: `${A}’s plugin is catching up`, text: 'It reads what happened while it was down. Nothing is sent until then.' }
    case 'adapterRestarting':
      return { tone: 'info', icon: 'refresh', title: `${A}’s plugin is restarting`, text: 'The status comes back when it is up. Nothing is sent until then.' }
    case 'adapterFailed':
      return {
        tone: 'warn',
        title: `${A}’s plugin stopped`,
        text: `It crashed again and again, so agentloft stopped trying. Until it runs, agentloft cannot tell what ${T} is doing and sends it nothing. The agent itself keeps running.`,
        actions: [
          { label: 'Restart plugin', primary: true, onClick: a.restartPlugin },
          { label: 'Show log', ghost: true, onClick: a.showLog },
        ],
      }
    case 'noStatusYet':
      return { tone: 'info', title: `No status from ${A} yet`, text: 'It has not said whether it is working. Texts for it wait until it does.', actions: [{ label: `Check ${A}’s setup`, onClick: a.checkSetup }] }
    case 'resuming':
      return { tone: 'info', icon: 'refresh', title: 'Resuming the session from before the restart', text: `${A} picks up where it left off.`, actions: [{ label: 'Start a new session', ghost: true, onClick: a.fresh }] }
    case 'resumeFailed':
      return {
        tone: 'error',
        title: 'The session did not resume',
        text: `${A} exited soon after resuming${p.code !== null && p.code !== undefined ? ` (code ${p.code})` : ''}. Its last output is below.`,
        actions: p.freshOffer
          ? [
              { label: 'Start a new session', primary: true, onClick: a.fresh },
              { label: 'Resume again', onClick: a.resume },
            ]
          : [
              { label: 'Resume again', primary: true, onClick: a.resume },
              { label: 'Start a new session', onClick: a.fresh },
            ],
      }
    case 'noSession':
      return { tone: 'info', title: 'No session to resume', text: `${A} had not started a session before the restart.`, actions: [{ label: 'Start a new session', primary: true, onClick: a.fresh }] }
    case 'startFailed':
      return {
        tone: 'error',
        title: `${A} did not start`,
        text: 'Its plugin could not start it. Its log says why.',
        actions: [
          { label: 'Run again', primary: true, onClick: a.resume },
          { label: 'Show log', ghost: true, onClick: a.showLog },
        ],
      }
    case 'guestStarted':
      return { tone: 'info', title: 'Started from a guest’s work', text: 'It does not resume on its own after a restart.', actions: [{ label: 'Resume it', primary: true, onClick: a.resume }] }
    case 'deliveryNotStarted':
      // The keys are the way out, typed into the terminal below: a button could not tell sending from clearing.
      return { tone: 'warn', icon: 'send', title: `${A} did not start on the text`, text: `It may still sit in its prompt, not sent. Press Enter in ${T} to send it, or Ctrl-C to clear it.` }
    default:
      return null
  }
}

/** Whether the agent's own notice already offers a new session for reason `reason`: the tab's notice then does not. */
export function noteOffersFresh(reason: string | null | undefined): boolean {
  return reason === 'resuming' || reason === 'resumeFailed' || reason === 'noSession'
}

function queued(p: AgentNotesProps): Note | null {
  if (p.queued <= 0) return null
  const n = p.queued
  const head = `${n} ${n > 1 ? 'texts wait' : 'text waits'} for ${p.title}`
  if (p.why === 'waitingForDraft')
    return {
      tone: 'info',
      icon: 'send',
      title: `${head}: waiting for your draft`,
      text: `You typed in ${p.title} and have not sent it. They go in once you send it or clear it (Enter or Ctrl-C).`,
      actions: [{ label: n > 1 ? 'Don’t send them' : 'Don’t send it', onClick: p.acts.clearQueue }],
    }
  if (p.why === 'waitingForTurn')
    return {
      tone: 'info',
      icon: 'send',
      title: `${head}: waiting for your turn to start`,
      text: `You just sent ${p.title} something. They go in once the turn it starts has ended.`,
      actions: [{ label: n > 1 ? 'Don’t send them' : 'Don’t send it', onClick: p.acts.clearQueue }],
    }
  if (p.why === 'deliveryNotStarted')
    return {
      tone: 'info',
      icon: 'send',
      title: `${head}: waiting for the text before them`,
      text: `They go in once ${p.agent} starts on it.`,
      actions: [{ label: n > 1 ? 'Don’t send them' : 'Don’t send it', onClick: p.acts.clearQueue }],
    }
  return {
    tone: 'info',
    icon: 'send',
    title: head,
    text: (
      <>
        {(p.queue ?? []).map((q) => (
          <span key={q.send} className="q">
            From {q.from === 'you' ? 'you' : q.from === 'room' ? 'its room' : q.from.name}: “{q.preview}”
          </span>
        ))}
        They go in one at a time, each when it waits for you.
      </>
    ),
    actions: [{ label: n > 1 ? 'Don’t send them' : 'Don’t send it', onClick: p.acts.clearQueue }],
  }
}

export function AgentNotes(p: AgentNotesProps): ReactNode {
  const notes = [why(p), queued(p)].filter((n): n is Note => n !== null)
  if (!notes.length) return null
  return (
    <div className="tstrips">
      {notes.map((n) => (
        <div key={n.title} className="tstrip">
          <Notice quiet tone={n.tone} {...(n.icon ? { icon: n.icon } : {})} title={n.title} actions={n.actions ?? []}>
            {n.text}
          </Notice>
        </div>
      ))}
    </div>
  )
}
