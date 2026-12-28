// Sending a file's notes: what the daemon is asked for, and what stays when it does not take them.

import { ConnectionClosed, ProtocolError } from '@agentloft/sdk/client.ts'
import type { FileInfo } from '@agentloft/sdk/protocol.gen.ts'
import { act, cleanup, fireEvent, screen } from '@testing-library/react'
import { useEffect, useState } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { renderInApp } from '../../../test/app.tsx'
import { SendSplit, type SplitSend } from '../../agents/SendHost.tsx'
import { Desk } from '../../notes/desk.ts'
import { NotesBar, NotesTrouble } from '../../notes/Notes.tsx'
import { useSending } from '../../notes/sending.tsx'
import { NotesStore } from '../../notes/store.ts'
import type { Documents } from '../documents.ts'
import { filePane } from './pane.ts'
import { fileSubject } from './subject.ts'

afterEach(cleanup)
const nothing = async () => {}
const FILE = { id: 3, project: 'p1', path: 'src/a.ts', generation: 1, preview: false } as unknown as FileInfo

function bar(o: { send?: () => unknown; unsaved?: boolean; given?: boolean; targets?: SplitSend['targets']; openTab?: SplitSend['openTab'] } = {}) {
  const desk = new Desk(new NotesStore(null), fileSubject({ project: 'p1', path: 'src/a.ts' }))
  desk.setWhole('Why?')
  const close = vi.fn()
  const sentTo = vi.fn()
  const split = { targets: o.targets ?? [{ terminal: 1, title: 'a', mark: 'C', status: 'waiting' }], kinds: [], press: nothing, pick: nothing, last: () => null, sentTo, openTab: o.openTab ?? (async () => 9) } as SplitSend
  const passing = vi.fn(async () => o.given !== false)
  const docs = { passing, view: () => (o.unsaved ? { unsaved: true, conflict: null } : null) } as unknown as Documents
  let setTargets: ((t: SplitSend['targets']) => void) | null = null
  function Host() {
    const sending = useSending(desk, filePane(FILE, docs, close))!
    return (
      <>
        <NotesBar desk={desk} listId="l" sending={sending} />
        <NotesTrouble desk={desk} sending={sending} />
      </>
    )
  }
  function Split() {
    const [targets, set] = useState(split.targets)
    useEffect(() => void (setTargets = set), [])
    return (
      <SendSplit.Provider value={{ ...split, targets }}>
        <Host />
      </SendSplit.Provider>
    )
  }
  const r = renderInApp(
    <Split />,
    { live: true, answer: (m) => (m === 'agents.send' ? (o.send?.() ?? { send: 's1' }) : { queued: [{ send: 's1' }] }) },
  )
  // oxlint-disable-next-line unicorn/consistent-function-scoping -- it belongs to the bar
  const press = (name: string | RegExp) => act(async () => (fireEvent.click(screen.getByRole('button', { name })), void (await new Promise((d) => setTimeout(d, 5)))))
  return { ...r, targets: (t: SplitSend['targets']) => act(() => setTargets?.(t)), desk, close, sentTo, press, sends: () => r.calls.filter((c) => c.method === 'agents.send').map((c) => c.params) }
}

it('names the open file and types the person’s own line; taken, the notes are gone and the file closes', async () => {
  const b = bar()
  await b.press('Send to a')
  expect(b.sends()).toEqual([{ terminal: 1, text: 'My notes on the file src/a.ts\n\nOn the whole file: Why?', file: 3, typed: 'These are my notes on src/a.ts. Please go through each one.' }])
  expect(b.desk.notes().whole).toBe('')
  expect(b.close).toHaveBeenCalledOnce()
  expect(b.sentTo).toHaveBeenCalledWith(1)
})

it('refused, everything stays and a notice says why', async () => {
  const b = bar({
    send: () => {
      throw new ProtocolError('refused', 'the tab is closed')
    },
  })
  await b.press('Send to a')
  expect(screen.getByText(/the tab is closed.*Your notes are all here/)).toBeTruthy()
  expect(screen.getByRole('button', { name: 'Choose another…' })).toBeTruthy()
  expect(b.desk.notes().whole).toBe('Why?')
  expect(b.close).not.toHaveBeenCalled()
})

it('nothing goes while the file is not saved, or without a note', async () => {
  const b = bar({ unsaved: true })
  await b.press('Send to a')
  expect(b.sends()).toEqual([])
  expect(screen.getByText(/could not be saved/)).toBeTruthy()
  cleanup()
  const empty = bar()
  act(() => empty.desk.setWhole(''))
  await empty.press('Send to a')
  expect(empty.sends()).toEqual([])
  expect(empty.desk.view().panel).toBe(true)
})

it('two presses send once', async () => {
  const b = bar()
  const send = screen.getByRole('button', { name: 'Send to a' })
  await act(async () => (fireEvent.click(send), fireEvent.click(send), void (await new Promise((d) => setTimeout(d, 5)))))
  expect(b.sends()).toHaveLength(1)
})

it('nothing goes while the page has not handed over its text', async () => {
  const b = bar({ given: false })
  await b.press('Send to a')
  expect(b.sends()).toEqual([])
  expect(screen.getByText(/not handed over its text/)).toBeTruthy()
})

it('a connection that went away with them: the notice says to look first', async () => {
  const b = bar({
    send: () => {
      throw new ConnectionClosed()
    },
  })
  await b.press('Send to a')
  expect(screen.getByText('Maybe not sent')).toBeTruthy()
  expect(b.desk.notes().whole).toBe('Why?')
})

it('the picker shows the notes as they are now, and sends what it shows', async () => {
  const b = bar()
  await b.press('Choose where to send')
  act(() => b.desk.setWhole('Why not?'))
  expect(screen.getByText(/On the whole file: Why not\?/)).toBeTruthy()
})

it('a button whose agent changed under the press asks instead', async () => {
  const b = bar()
  const send = screen.getByRole('button', { name: 'Send to a' })
  fireEvent.pointerDown(send)
  b.targets([{ terminal: 2, title: 'b', mark: 'C', status: 'waiting' }])
  await act(async () => (fireEvent.click(screen.getByRole('button', { name: 'Send to b' }), { detail: 1 }), void (await new Promise((d) => setTimeout(d, 5)))))
  expect(b.sends()).toEqual([])
  expect(screen.getByRole('dialog', { hidden: true })).toBeTruthy()
})
