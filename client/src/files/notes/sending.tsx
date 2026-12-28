// Sending a file's notes to an agent: which tab is offered, the picker for another, and what a send comes to. Taken or
// waiting, the notes are gone from the file, the overlay closes and the agent's tab is shown; else all stays as it was.

import type { FileInfo } from '@agentloft/sdk/protocol.gen.ts'
import { useCallback, useContext, useRef, useState, type ReactNode, type RefObject } from 'react'
import { SendSplit } from '../../agents/SendHost.tsx'
import { canTake, dropWords, nameOf, refuseWords, SendPanel, type NewTab, type SendTarget } from '../../agents/SendPanel.tsx'
import { HereContext, useApp, why } from '../../context.ts'
import { hideOverlays } from '../../main/Overlays.tsx'
import type { Session } from '../../session/session.ts'
import { toast } from '../../ui/toast.tsx'
import type { Documents } from '../documents.ts'
import { compose, tooLong, typedLine } from './compose.ts'
import type { Desk } from './desk.ts'
import { count, notesStore } from './store.ts'
import { Waiting } from './waiting.ts'

export interface Sending {
  /** The tab a press sends to; null: the person picks. */
  to: SendTarget | null
  name(t: SendTarget): string
  busy: boolean
  press(): void
  pick(): void
  /** The button the picker opens under. */
  more: RefObject<HTMLButtonElement | null>
  picker: ReactNode
}

const all = new WeakMap<Session, Waiting>()
function waitingOf(session: Session): Waiting {
  let w = all.get(session)
  if (!w) all.set(session, (w = new Waiting(session, notesStore)))
  return w
}

/** The tab the file is from, else the one behind the overlay, else the one this window sent to last, else the only one. */
export function offered(targets: readonly SendTarget[], ...first: (number | null | undefined)[]): SendTarget | null {
  const able = targets.filter((t) => canTake(t.status))
  for (const terminal of first) {
    const t = able.find((x) => x.terminal === terminal)
    if (t) return t
  }
  return able.length === 1 ? able[0]! : null
}

const KEPT = 'Your notes are all here.'

export function useSending(desk: Desk | null, f: FileInfo, docs: Documents, close: () => void): Sending | null {
  const { session, model } = useApp()
  const split = useContext(SendSplit)
  const here = useContext(HereContext)
  const more = useRef<HTMLButtonElement>(null)
  const [busy, setBusy] = useState(false)
  /** The text as the picker shows it. */
  const [picking, setPicking] = useState<string | null>(null)
  const running = useRef(false)
  const place = useCallback((el: HTMLElement) => {
    const b = more.current?.getBoundingClientRect()
    if (!b) return
    const m = el.getBoundingClientRect()
    const left = Math.max(8, Math.min(b.right - m.width, innerWidth - m.width - 8))
    const top = Math.max(8, Math.min(b.bottom + 4, innerHeight - m.height - 8))
    Object.assign(el.style, { position: 'fixed', inset: 'auto', left: `${left}px`, top: `${top}px` })
  }, [])
  if (!desk || !split) return null
  const { targets, kinds } = split
  const to = offered(targets, f.openedBy, here?.tab?.terminal, split.last())
  const project = model.projects.find((p) => p.id === f.project)?.name ?? ''

  /** Whether there is something to send; says what to do when there is not. */
  const written = (): boolean => {
    if (count(desk.notes()) > 0) return true
    desk.openPanel(true)
    toast('Write a note first: select text, or say something about the whole file')
    return false
  }

  const send = async (at: SendTarget | NewTab) => {
    if (running.current || !written()) return
    running.current = true
    setBusy(true)
    setPicking(null)
    desk.trouble(null)
    const waiting = waitingOf(session)
    const label = 'agent' in at ? `the new ${kinds.find((k) => k.agent === at.agent)?.label ?? at.agent} tab` : `“${nameOf(targets, at)}”`
    const not = (text: string, another = true) => desk.trouble({ title: 'Not sent', text: `${text} ${KEPT}`, another })
    let opened: number | null = null
    const undo = () => opened !== null && void session.call('terminal.close', { terminal: opened }).catch(() => {})
    try {
      // The agent reads the file from the disk. Its page also says first where the notes are now.
      await docs.passing(f)
      const doc = docs.view(f)
      if (doc && (doc.unsaved || doc.conflict)) return not('What you typed in the file could not be saved.', false)
      const notes = desk.notes()
      const { path } = desk.at
      const text = compose(path, notes)
      if (text === null) return
      if (tooLong(text)) return not('The notes are too long for one text. Remove or shorten some.', false)
      const terminal = 'agent' in at ? (opened = await split.openTab(at)) : at.terminal
      const { send: id } = await session.call('agents.send', { terminal, text, file: f.id, typed: typedLine(path) })
      // What the daemon did with it at once is here before this answer; else the text waits for its agent.
      await session.call('agents.queue', { terminal }).catch(() => null)
      const got = waiting.early(id)
      if (got?.kind === 'refused' || got?.kind === 'dropped') {
        undo()
        return not(got.kind === 'dropped' ? dropWords(got.reason, label) : `${refuseWords(got.reason, text, label).head}.`)
      }
      split.sentTo(terminal)
      const where = { ...desk.at }
      desk.sent(notes)
      if (!got) waiting.add(id, { terminal, title: label, at: where, notes, text })
      hideOverlays()
      close()
      here?.pick(f.project, terminal)
      toast(got ? `Your notes are with ${label}` : `Your notes wait for ${label}: they go in once it waits for you`)
    } catch (e) {
      undo()
      not(`${label[0]!.toUpperCase()}${label.slice(1)}: ${why(e)}.`)
    } finally {
      running.current = false
      setBusy(false)
    }
  }

  const pick = () => {
    if (running.current || !written()) return
    setPicking(compose(desk.at.path, desk.notes()))
  }
  return {
    to,
    name: (t) => nameOf(targets, t),
    busy,
    press: () => (to ? void send(to) : pick()),
    pick,
    more,
    picker:
      picking === null ? null : (
        <SendPanel
          plugin="your notes"
          own="These are your notes on the file."
          project={project}
          text={picking}
          typed={typedLine(desk.at.path)}
          targets={targets}
          preselect={to?.terminal ?? null}
          outcome={null}
          kinds={kinds}
          onSend={(terminal) => {
            const t = targets.find((x) => x.terminal === terminal)
            if (t) void send(t)
          }}
          onSendNew={(t) => void send(t)}
          onClose={() => setPicking(null)}
          onDontSend={() => {}}
          place={place}
        />
      ),
  }
}
