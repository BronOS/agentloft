// Notes on something that is not a file: all of it goes by what the subject says of itself.

import { act, cleanup, fireEvent, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { renderInApp } from '../../test/app.tsx'
import { SendSplit, type SplitSend } from '../agents/SendHost.tsx'
import { fileSubject } from '../files/notes/subject.ts'
import type { NoteMark } from '../plugins/pageFile.ts'
import type { Session } from '../session/session.ts'
import { Toasts } from '../ui/toast.tsx'
import { composeNotes } from './compose.ts'
import { Desk } from './desk.ts'
import { NotesBar, NotesTrouble, WithNotes } from './Notes.tsx'
import { useSending } from './sending.tsx'
import { NotesStore } from './store.ts'
import type { Place, Subject, SubjectPane } from './subject.ts'
import { Waiting } from './waiting.ts'

afterEach(cleanup)

/** A place by characters: a mail has no lines. */
interface Span extends Place {
  from: number
  to: number
}
const span = (from: number, quote: string): Span => ({ from, to: from + quote.length, quote })

const MAIL: Subject<Span> = {
  key: 'mail/42',
  name: 'Invoice 7',
  kind: 'mail',
  hints: { note: 'What to do about it…', whole: 'Ask about it…' },
  isPlace: (x): x is Span => typeof x === 'object' && x !== null && 'quote' in x && 'from' in x && 'to' in x,
  order: (a, b) => a.from - b.from,
  at: (p) => `At ${p.from}`,
  compose: (n) => ({ text: composeNotes('About a mail', MAIL, n), typed: 'Please read my notes.' }),
}

/** A browser's storage, as far as the store uses it. */
function storage() {
  const m = new Map<string, string>()
  return { m, getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) } as unknown as Storage & { m: Map<string, string> }
}

function desk(store = new NotesStore(storage())) {
  const d = new Desk(store, MAIL)
  const shown: (NoteMark<Span>[] | null)[] = []
  d.subscribe(() => {})
  const page = d.open({ show: (n) => shown.push(n), reveal: () => {} })
  page.takes(true)
  const write = (on: Span, text: string) => {
    page.selected(on, null)
    d.write()
    d.add(text)
  }
  return { d, page, shown, write }
}

describe('what is kept', () => {
  it('under the subject’s own key and in its own order; what is no place in it is left out', () => {
    const s = storage()
    const store = new NotesStore(s)
    const file = fileSubject({ project: 'p1', path: 'a.ts' })
    store.set(file, { notes: [], whole: 'On the file' })
    const { d, write } = desk(store)
    write(span(90, 'the total'), 'Too much?')
    write(span(5, 'Dear Oleg'), 'Who is it?')
    expect(d.notes().notes.map((n) => n.on.from)).toEqual([5, 90])
    expect([...s.m.keys()]).toEqual(['agentloft.notes.p1:a.ts', 'agentloft.notes.mail/42'])
    expect(new NotesStore(s).get(MAIL)).toEqual(d.notes())
    expect(store.get(file).whole).toBe('On the file')

    const passage = { line: 1, column: 0, endLine: 1, endColumn: 1, quote: 'x' }
    s.setItem('agentloft.notes.mail/42', JSON.stringify({ notes: [{ id: 1, text: 'a', on: passage, gone: false }, { id: 2, text: 'b', on: span(1, 'x'), gone: false }], whole: '' }))
    expect(new NotesStore(s).get(MAIL).notes.map((n) => n.id)).toEqual([2])
  })
})

describe('the desk', () => {
  it('the page gets the subject’s own places, and tells them', () => {
    const { d, page, shown, write } = desk(new NotesStore(null))
    write(span(5, 'Dear Oleg'), 'Who?')
    const { id } = d.notes().notes[0]!
    expect(shown.at(-1)).toEqual([{ id, number: 1, ...span(5, 'Dear Oleg') }])
    const was = d.notes()
    page.moved([{ id, ...span(5, 'Dear Oleg') }])
    expect(d.notes()).toBe(was)
    page.moved([{ id, ...span(7, 'Dear Oleg') }])
    expect(d.notes().notes[0]!.on).toEqual(span(7, 'Dear Oleg'))
  })
})

function sendable(o: { before?: string; from?: number } = {}) {
  const { d, page, write } = desk()
  write(span(5, 'Dear Oleg'), 'Who?')
  const after = vi.fn()
  const split = {
    targets: [1, 2].map((terminal) => ({ terminal, title: `t${terminal}`, mark: 'C', status: 'waiting' })),
    kinds: [], last: () => 1, sentTo: () => {}, openTab: async () => 9,
  } as unknown as SplitSend
  const pane: SubjectPane = { project: 'p1', from: o.from, on: { placement: 5 }, before: async () => o.before ?? null, after }
  function Host() {
    const sending = useSending(d, pane)!
    return (
      <>
        <NotesBar desk={d} listId="l" sending={sending} />
        <NotesTrouble desk={d} sending={sending} />
        <div className="window">
          <WithNotes desk={d} listId="l" toText={() => {}} sending={sending}>
            <div />
          </WithNotes>
        </div>
      </>
    )
  }
  const r = renderInApp(<SendSplit.Provider value={split}><Host /></SendSplit.Provider>, {
    live: true,
    answer: (m) => (m === 'agents.send' ? { send: 's1' } : { queued: [{ send: 's1' }] }),
  })
  // oxlint-disable-next-line unicorn/consistent-function-scoping -- it belongs to the bar
  const press = (name: string) => act(async () => (fireEvent.click(screen.getByRole('button', { name })), void (await new Promise((done) => setTimeout(done, 5)))))
  return { d, page, after, press, sends: () => r.calls.filter((c) => c.method === 'agents.send').map((c) => c.params) }
}

describe('Send', () => {
  it('offers the tab it is from, and sends the subject’s own text, line and target', async () => {
    const x = sendable({ from: 2 })
    await x.press('Send to t2')
    expect(x.sends()).toEqual([{ terminal: 2, text: 'About a mail\n\n1. At 5:\n   > Dear Oleg\n   Note: Who?', placement: 5, typed: 'Please read my notes.' }])
    expect(x.after).toHaveBeenCalledExactlyOnceWith(true)
    expect(x.d.notes().notes).toEqual([])
  })

  it('nothing goes while the subject is not ready, and the notice says why', async () => {
    const x = sendable({ before: 'The mail is not here yet.' })
    await x.press('Send to t1')
    expect(x.sends()).toEqual([])
    expect(screen.getByText('The mail is not here yet. Your notes are all here.')).toBeTruthy()
    expect(x.after).not.toHaveBeenCalled()
    expect(x.d.notes().notes).toHaveLength(1)
  })

  it('notes that wait and are never taken go back to it, by its name', () => {
    let heard: ((d: unknown) => void) | null = null
    const client = { on: (_: string, f: (d: unknown) => void) => ((heard = f), () => {}) }
    const store = new NotesStore(null)
    const waiting = new Waiting({ client, onClient: () => {}, subscribe: () => {}, call: async () => ({ queued: [], settled: [] }) } as unknown as Session, store)
    renderInApp(<Toasts />)
    waiting.add('s1', { terminal: 1, title: '“a”', on: () => MAIL, notes: { notes: [], whole: 'Who?' }, text: 'x' })
    act(() => heard?.({ send: 's1', terminal: 1, outcome: 'dropped', reason: 'closed' }))
    expect(store.get(MAIL).whole).toBe('Who?')
    expect(screen.getByText(/Your notes are back on Invoice 7/)).toBeTruthy()
  })

  it('all words are about what it is', async () => {
    const x = sendable()
    expect(screen.getByRole('textbox', { name: 'On the whole mail' }).getAttribute('placeholder')).toBe('Ask about it…')
    expect(screen.getByText('At 5')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Dear Oleg' }).title).toBe('Show it in the mail')
    // The field for a new note stands in the window, over its pages.
    act(() => x.page.selected(span(90, 'the total'), null))
    fireEvent.click(screen.getByRole('button', { name: /^Add note/ }))
    const field = screen.getByRole('textbox', { name: 'Your note' })
    expect(field.getAttribute('placeholder')).toBe('What to do about it…')
    // What it is on is said again only for a page that is not taken at its word (`fixed`); a file's marks it.
    expect(field.getAttribute('aria-describedby')).toBeNull()
    expect(document.querySelector('.notebox .q')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await x.press('Choose where to send')
    expect(screen.getByText(/These are your notes on the mail\./)).toBeTruthy()
    expect(document.body.textContent).not.toMatch(/\bfile\b/)
  })
})
