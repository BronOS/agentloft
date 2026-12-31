// Sending notes to an agent: which tab is offered, the picker for another, and what a send comes to. Taken or waiting,
// the notes are gone from their subject and the agent's tab is shown; else all stays as it was.

import { ConnectionClosed } from '@agentloft/sdk/client.ts'
import { useCallback, useContext, useEffect, useRef, useState, useSyncExternalStore, type ReactNode, type RefObject } from 'react'
import { SendSplit } from '../agents/SendHost.tsx'
import { SendPanel } from '../agents/SendPanel.tsx'
import { canTake, dropWords, nameOf, refuseWords, type NewTab, type SendTarget } from '../agents/sendWords.ts'
import { HereContext, useApp, why } from '../context.ts'
import type { Session } from '../session/session.ts'
import { toast } from '../ui/toast.tsx'
import { tooLong } from './compose.ts'
import type { Desk } from './desk.ts'
import { count, NONE, notesStore, PREFIX, type Notes } from './store.ts'
import type { Item, Subject, SubjectPane } from './subject.ts'
import { Waiting } from './waiting.ts'

export interface Sending {
  /** Where a press sends to, as the button says it; null: the person picks. `key` tells one from another. */
  to: { key: string; words: string; mark: string } | null
  /** The subject goes without a note too. */
  bare: boolean
  busy: boolean
  /** `seen`: the key of what the button named as it was pressed down; another by now is not sent to. */
  press(seen?: string | null): void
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

/** The tab the subject is from, else the one behind the overlay, else the one this window sent to last, else the only one. */
export function offered(targets: readonly SendTarget[], ...first: (number | null | undefined)[]): SendTarget | null {
  const able = targets.filter((t) => canTake(t.status))
  for (const terminal of first) {
    const t = able.find((x) => x.terminal === terminal)
    if (t) return t
  }
  return able.length === 1 ? able[0]! : null
}

const KEPT = 'Your notes are all here.'
const still = () => () => {}
const none = () => NONE

/** One window at a time sends a subject's notes: the next one then finds them gone. A page without a secure address has no
 * locks, and there two windows would have to send within the same moment. */
async function alone(on: Subject, run: () => Promise<void>): Promise<void> {
  if (!globalThis.navigator?.locks) return run()
  await navigator.locks.request(PREFIX + on.key, run)
}

export function useSending(desk: Desk | null, pane: SubjectPane): Sending | null {
  const { session, model } = useApp()
  const split = useContext(SendSplit)
  const here = useContext(HereContext)
  const more = useRef<HTMLButtonElement>(null)
  const [picking, setPicking] = useState(false)
  /** What the picker shows of the subject itself; null until it is there. */
  const [item, setItem] = useState<Item | null>(null)
  /** The picker that asked for it last. */
  const asked = useRef(0)
  // The picker shows the notes as they are now.
  const notesNow = useSyncExternalStore(desk?.subscribe ?? still, desk?.notes ?? none)
  const busy = useSyncExternalStore(desk?.subscribe ?? still, () => desk?.view().sending ?? false)
  /** Whether the subject is on show: the overlays may be hidden, or show another one, while a send is on its way. */
  const shown = useRef(false)
  useEffect(() => {
    shown.current = true
    return () => {
      shown.current = false
      // A picker that is gone sends nothing, so no text for it is missed.
      // oxlint-disable-next-line react-hooks/exhaustive-deps -- the last one that asked, whichever that is by now
      asked.current++
    }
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
  const open = offered(targets, pane.from, here?.tab?.terminal, split.last())
  const kind = pane.newTab && kinds.find((k) => k.agent === pane.newTab!.agent)
  // Nowhere else when that agent is not here now: the person picks then.
  const main = pane.newTab ? (kind ? pane.newTab : null) : open
  const to = main === null ? null : 'agent' in main ? { key: `new:${main.agent}`, words: `Send to a new ${kind!.label} tab`, mark: kind!.mark } : { key: `tab:${main.terminal}`, words: `Send to ${nameOf(targets, main)}`, mark: main.mark }
  const the = `the ${desk.subject.kind}`
  const project = model.projects.find((p) => p.id === pane.project)?.name ?? ''

  /** Whether there is something to send; says what to do when there is not. */
  const written = (): boolean => {
    if (pane.item || count(desk.notes()) > 0) return true
    desk.openPanel(true)
    toast(`Write a note first: select text, or say something about the whole ${desk.subject.kind}`)
    return false
  }

  /** The notice in the pane, and a toast too when the person closed or hid the pane meanwhile: they would not know. */
  const failed = (title: string, words: string, another: boolean) => {
    const mine = count(desk.notes()) > 0
    desk.trouble({ title, text: mine ? `${words} ${KEPT}` : words, another })
    if (!desk.onShow) toast(`${title}: ${words}${mine ? ` Your notes are still on ${desk.subject.name}` : ''}`, { error: true })
  }
  const not = (words: string, another = true): null => {
    failed('Not sent', words, another)
    return null
  }

  /** The subject's own text, for a pane that sends it; undefined, and why was said, when there is none. */
  const asks = async (): Promise<Item | null | undefined> => {
    const got = pane.item ? await pane.item.get() : null
    return got && 'no' in got ? void not(got.no, false) : got
  }

  /** What goes now, once the subject is ready for the agent; null, and why was said, when nothing may go. `had`: there were
   * notes as the person pressed. */
  const taken = async (it: Item | null, had: boolean): Promise<{ notes: Notes; text: string; typed: string } | null> => {
    const no = await pane.before()
    if (no !== null) return not(no, false)
    const notes = desk.latest()
    const what = had && count(notes) === 0 ? null : desk.subject.compose(notes, it)
    if (!what) {
      toast('These notes were sent from another window, or removed there')
      return null
    }
    return tooLong(what.text) ? not('The notes are too long for one text. Remove or shorten some.', false) : { notes, ...what }
  }

  /** `read`: the text as the picker showed it, and the subject's own in it. */
  const send = async (at: SendTarget | NewTab, read?: { text: string; item: Item | null }) => {
    if (!written() || !desk.start()) return
    const had = count(desk.notes()) > 0
    shut()
    const label = 'agent' in at ? `the new ${kinds.find((k) => k.agent === at.agent)?.label ?? at.agent} tab` : `“${nameOf(targets, at)}”`
    try {
      await alone(desk.subject, () => sendNow(at, label, had, read))
    } finally {
      desk.end()
    }
  }

  const sendNow = async (at: SendTarget | NewTab, label: string, had: boolean, read: { text: string; item: Item | null } | undefined) => {
    const waiting = waitingOf(session)
    let opened: number | null = null
    /** The connection the text went out on. */
    let on: Session['client'] = null
    const undo = () => opened !== null && void session.call('terminal.close', { terminal: opened }).catch(() => {})
    try {
      const it = read ? read.item : await asks()
      if (it === undefined) return
      let what = await taken(it, had)
      if (!what) return
      if (read !== undefined && what.text !== read.text) {
        if (!desk.onShow) return void not('Your notes changed meanwhile.')
        setPicking(true)
        toast('Your notes changed meanwhile: look at them, then send')
        return
      }
      if ('agent' in at) {
        opened = await split.openTab(at)
        // That took a while, and the subject was there to write on.
        const before = what.text
        what = await taken(it, had)
        if (what && what.text !== before) what = not('Your notes changed while the new tab opened.')
        if (!what) return void undo()
      }
      const { notes, text, typed } = what
      const mine = count(notes) > 0
      const terminal = opened ?? (at as SendTarget).terminal
      on = session.client
      const { send: id } = await session.call('agents.send', { terminal, text, ...pane.on, typed })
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
      if (!got) waiting.add(id, { terminal, title: label, on: () => desk.subject, notes, text })
      const onShow = shown.current
      pane.after(onShow)
      if (onShow) here?.pick(pane.project, terminal)
      const [sent, wait] = mine ? ['Your notes are', 'Your notes wait'] : [`The ${desk.subject.kind} is`, `The ${desk.subject.kind} waits`]
      toast(got ? `${sent} with ${label}` : `${wait} for ${label}: ${mine ? 'they go' : 'it goes'} in once ${mine ? 'it' : 'the agent'} waits for you`)
    } catch (e) {
      if (on && e instanceof ConnectionClosed) {
        // It may have them: a new tab stays, and nothing is sent again by itself.
        return failed('Maybe not sent', `The connection went away just then. Look whether ${label} has ${had ? 'your notes before you send them' : `${the} before you send it`} again.`, false)
      }
      undo()
      not(`${label[0]!.toUpperCase()}${label.slice(1)}: ${why(e)}.`)
    }
  }

  const pick = () => {
    if (busy || !written()) return
    setItem(null)
    setPicking(true)
    if (!pane.item) return
    const mine = ++asked.current
    void pane.item.get().then((it) => {
      if (asked.current !== mine) return
      if (!('no' in it)) return setItem(it)
      shut()
      not(it.no, false)
    })
  }
  const shut = () => {
    asked.current++
    setPicking(false)
  }
  const waits = pane.item !== undefined && item === null
  const going = picking && !waits ? desk.subject.compose(notesNow, item) : null
  const read = going && { text: going.text, item }
  return {
    to,
    bare: pane.item !== undefined,
    busy,
    press: (seen) => (main && (seen === undefined || seen === to?.key) ? void send(main) : pick()),
    // With the picker open the choice is made there.
    key: () => void (picking || (main ? void send(main) : pick())),
    pick,
    more,
    picker:
      !picking || (going === null && !waits) ? null : (
        <SendPanel
          plugin={pane.item?.by ?? 'your notes'}
          own={!pane.item ? `These are your notes on ${the}.` : count(notesNow) ? `This is ${the}, with your notes on it.` : `This is ${the}.`}
          project={project}
          text={going?.text ?? null}
          typed={going?.typed ?? null}
          targets={targets}
          preselect={open?.terminal ?? null}
          dflt={pane.newTab ? { newTab: pane.newTab } : null}
          none={pane.newTab !== undefined && main === null}
          outcome={null}
          kinds={kinds}
          onSend={(terminal) => {
            const t = targets.find((x) => x.terminal === terminal)
            if (t && read) void send(t, read)
          }}
          onSendNew={(t) => read && void send(t, read)}
          onClose={shut}
          onDontSend={() => {}}
          place={place}
        />
      ),
  }
}
