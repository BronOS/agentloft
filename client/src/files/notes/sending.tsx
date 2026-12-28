// Sending a file's notes to an agent: which tab is offered, the picker for another, and what a send comes to. Taken or
// waiting, the notes are gone from the file, the overlay closes and the agent's tab is shown; else all stays as it was.

import type { FileInfo } from '@agentloft/sdk/protocol.gen.ts'
import { ConnectionClosed } from '@agentloft/sdk/client.ts'
import { useCallback, useContext, useEffect, useRef, useState, useSyncExternalStore, type ReactNode, type RefObject } from 'react'
import { SendSplit } from '../../agents/SendHost.tsx'
import { canTake, dropWords, nameOf, refuseWords, SendPanel, type NewTab, type SendTarget } from '../../agents/SendPanel.tsx'
import { HereContext, useApp, why } from '../../context.ts'
import { hideOverlays } from '../../main/Overlays.tsx'
import type { Session } from '../../session/session.ts'
import { toast } from '../../ui/toast.tsx'
import type { Documents } from '../documents.ts'
import { compose, tooLong, typedLine } from './compose.ts'
import type { Desk } from './desk.ts'
import { count, NONE, notesStore, type FileNotes, type Where } from './store.ts'
import { Waiting } from './waiting.ts'

export interface Sending {
  /** The tab a press sends to; null: the person picks. */
  to: SendTarget | null
  name(t: SendTarget): string
  busy: boolean
  /** `seen`: the tab the button named as it was pressed down; another by now is not sent to. */
  press(seen?: number | null): void
  /** The key that sends, from a field. */
  key(): void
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
/** How often the page is asked for its text before a send is given up: some 3 s in all. */
const HAND_OVERS = 10
const still = () => () => {}
const none = () => NONE

/** One window at a time sends a file's notes: the next one then finds them gone. A page without a secure address has no
 * locks, and there two windows would have to send within the same moment. */
async function alone(at: Where, run: () => Promise<void>): Promise<void> {
  if (!globalThis.navigator?.locks) return run()
  await navigator.locks.request(`agentloft.notes.${at.project}:${at.path}`, run)
}

export function useSending(desk: Desk | null, f: FileInfo, docs: Documents, close: (shown: boolean) => void): Sending | null {
  const { session, model } = useApp()
  const split = useContext(SendSplit)
  const here = useContext(HereContext)
  const more = useRef<HTMLButtonElement>(null)
  const [picking, setPicking] = useState(false)
  // The picker shows the notes as they are now.
  const notesNow = useSyncExternalStore(desk?.subscribe ?? still, desk?.notes ?? none)
  const busy = useSyncExternalStore(desk?.subscribe ?? still, () => desk?.view().sending ?? false)
  /** Whether the file is on show: the overlays may be hidden, or show another file, while a send is on its way. */
  const shown = useRef(false)
  useEffect(() => {
    shown.current = true
    return () => void (shown.current = false)
  }, [])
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

  const not = (words: string, another = true): null => {
    desk.trouble({ title: 'Not sent', text: `${words} ${KEPT}`, another })
    return null
  }

  /** What goes now, once the file is on the disk as the person sees it; null, and why was said, when nothing may go. The
   * agent reads the file from there, and its page also says first where the notes are now. */
  const taken = async (): Promise<{ notes: FileNotes; text: string } | null> => {
    // Each try waits a moment by itself: a busy computer's page may need a few.
    let given = false
    // oxlint-disable-next-line no-await-in-loop
    for (let i = 0; i < HAND_OVERS && !given; i++) given = await docs.passing(f)
    if (!given) return not('The page of the file has not handed over its text yet. Try again in a moment.', false)
    const doc = docs.view(f)
    if (doc && (doc.unsaved || doc.conflict)) return not('What you typed in the file could not be saved.', false)
    const notes = desk.latest()
    const text = compose(desk.at.path, notes)
    if (text === null) {
      toast('These notes were sent from another window, or removed there')
      return null
    }
    return tooLong(text) ? not('The notes are too long for one text. Remove or shorten some.', false) : { notes, text }
  }

  /** `read`: the text as the picker showed it. */
  const send = async (at: SendTarget | NewTab, read?: string) => {
    if (!written() || !desk.start()) return
    setPicking(false)
    const label = 'agent' in at ? `the new ${kinds.find((k) => k.agent === at.agent)?.label ?? at.agent} tab` : `“${nameOf(targets, at)}”`
    try {
      await alone(desk.at, () => sendNow(at, label, read))
    } finally {
      desk.end()
    }
  }

  const sendNow = async (at: SendTarget | NewTab, label: string, read: string | undefined) => {
    const waiting = waitingOf(session)
    let opened: number | null = null
    /** The connection the text went out on. */
    let on: Session['client'] = null
    const undo = () => opened !== null && void session.call('terminal.close', { terminal: opened }).catch(() => {})
    try {
      let what = await taken()
      if (!what) return
      if (read !== undefined && what.text !== read) {
        setPicking(true)
        toast('Your notes changed meanwhile: look at them, then send')
        return
      }
      if ('agent' in at) {
        opened = await split.openTab(at)
        // That took a while, and the file was there to type in.
        const before = what.text
        what = await taken()
        if (what && what.text !== before) what = not('Your notes changed while the new tab opened.')
        if (!what) return void undo()
      }
      const { notes, text } = what
      const terminal = opened ?? (at as SendTarget).terminal
      on = session.client
      const { send: id } = await session.call('agents.send', { terminal, text, file: f.id, typed: typedLine(desk.at.path) })
      on = null
      // What the daemon did with it at once is here before this answer; else the text waits for its agent.
      await session.call('agents.queue', { terminal }).catch(() => null)
      const got = waiting.early(id)
      if (got?.kind === 'refused' || got?.kind === 'dropped') {
        undo()
        return void not(got.kind === 'dropped' ? dropWords(got.reason, label) : `${refuseWords(got.reason, text, label).head}.`)
      }
      split.sentTo(terminal)
      desk.sent(notes)
      if (!got) waiting.add(id, { terminal, title: label, at: () => desk.at, notes, text })
      close(shown.current)
      if (shown.current) {
        hideOverlays()
        here?.pick(f.project, terminal)
      }
      toast(got ? `Your notes are with ${label}` : `Your notes wait for ${label}: they go in once it waits for you`)
    } catch (e) {
      if (on && e instanceof ConnectionClosed) {
        // It may have them: a new tab stays, and nothing is sent again by itself.
        return desk.trouble({ title: 'Maybe not sent', text: `The connection went away just then. Look whether ${label} has your notes before you send them again. ${KEPT}`, another: false })
      }
      undo()
      not(`${label[0]!.toUpperCase()}${label.slice(1)}: ${why(e)}.`)
    }
  }

  const pick = () => {
    if (!busy && written()) setPicking(true)
  }
  const text = picking ? compose(desk.at.path, notesNow) : null
  return {
    to,
    name: (t) => nameOf(targets, t),
    busy,
    press: (seen) => (to && (seen === undefined || seen === to.terminal) ? void send(to) : pick()),
    // With the picker open the choice is made there.
    key: () => void (picking || (to ? void send(to) : pick())),
    pick,
    more,
    picker:
      text === null ? null : (
        <SendPanel
          plugin="your notes"
          own="These are your notes on the file."
          project={project}
          text={text}
          typed={typedLine(desk.at.path)}
          targets={targets}
          preselect={to?.terminal ?? null}
          outcome={null}
          kinds={kinds}
          onSend={(terminal) => {
            const t = targets.find((x) => x.terminal === terminal)
            if (t) void send(t, text)
          }}
          onSendNew={(t) => void send(t, text)}
          onClose={() => setPicking(false)}
          onDontSend={() => {}}
          place={place}
        />
      ),
  }
}
