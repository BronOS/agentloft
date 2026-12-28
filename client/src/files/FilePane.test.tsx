import { ConnectionClosed, ProtocolError } from '@agentloft/sdk/client.ts'
import type { FileInfo, FilesReadResult } from '@agentloft/sdk/protocol.gen.ts'
import { act, cleanup, fireEvent, screen } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { renderInApp } from '../../test/app.tsx'
import { WinContext, type Win } from '../context.ts'
import { focus } from '../terminal/focus.ts'
import type { Held } from './FileBar.tsx'
import { FilePane, loadOwners } from './FilePane.tsx'
import { focusFile, typesIn } from './keys.ts'

// The pane fetches this part when the first file opens.
beforeAll(() => loadOwners())
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const FILE: FileInfo = { id: 3, project: 'p1', path: 'src/webhooks/retry.ts', opener: { kind: 'card' }, preview: false, generation: 1 }
const refused = (reason: string) => new ProtocolError('failed', 'no', undefined, undefined, reason)
const textOf = (text: string, over: Partial<FilesReadResult> = {}) => ({ size: text.length, revision: `r:${text}`, text: { utf8: true, lineEnds: 'lf', bom: false }, bytes: { token: text, length: text.length, cut: false }, ...over }) as FilesReadResult

const nothing = () => {}
const settle = () => act(async () => void (await new Promise((done) => setTimeout(done, 5))))

/** A pane with its file; each token stands for the text it names. */
async function pane(o: { file?: FileInfo; held?: Held; guest?: boolean; answer(p: { generation: number; form?: string }): unknown; bytes?: (token: string) => string }) {
  vi.stubGlobal('fetch', async (url: string) => new Response((o.bytes ?? decodeURIComponent)(url.slice(3))))
  const did: unknown[] = []
  let show: (f: FileInfo) => void = nothing
  function Host() {
    const [f, set] = useState(o.file ?? FILE)
    show = set
    const win = { files: new Map(o.guest ? [] : [[f.id, f]]), guest: o.guest ?? false, actions: { closeFile: (id: number) => did.push(['close', id]), placeFile: (id: number, place: string) => did.push([place, id]) } } as unknown as Win
    return (
      <WinContext.Provider value={win}>
        <FilePane file={3} held={o.held ?? 'tab'} />
      </WinContext.Provider>
    )
  }
  const r = renderInApp(<Host />, { live: true, guest: o.guest ?? false, answer: (_m, p) => o.answer(p as { generation: number }) })
  await settle()
  return { ...r, did, settle, show: (f: FileInfo) => act(() => show(f)) }
}

describe('a file’s pane', () => {
  it('shows text with its lines, and the line it was opened at', async () => {
    const r = await pane({ file: { ...FILE, line: 2 }, answer: () => textOf('one\ntwo\nthree') })
    expect(r.container.querySelector('pre')!.textContent).toBe('one\ntwo\nthree')
    expect(r.container.querySelector('.gut')!.textContent).toBe('1\n2\n3')
    expect(r.container.querySelector<HTMLElement>('.at')!.dataset.line).toBe('2')
    expect(r.container.querySelector('.where')!.textContent).toBe('src/webhooks/retry.ts')
    // Its tab closes it.
    expect(screen.queryAllByRole('button').map((b) => b.getAttribute('aria-label') ?? b.textContent)).toEqual(['Download retry.ts', 'Open with…'])
  })

  it('is drawn at once when the window has fetched what draws it: nothing stands in for it', async () => {
    const win = { files: new Map([[3, FILE]]), guest: false, actions: {} } as unknown as Win
    const r = renderInApp(
      <WinContext.Provider value={win}>
        <FilePane file={3} />
      </WinContext.Provider>,
      { live: true, answer: () => textOf('one') },
    )
    expect(r.container.querySelector('.where')!.textContent).toBe('src/webhooks/retry.ts')
    await settle()
  })

  it('a preview never shows one file’s text under another’s name', async () => {
    let late: (r: FilesReadResult) => void = nothing
    const r = await pane({ answer: (p) => (p.generation === 1 ? textOf('first') : p.generation === 2 ? new Promise((done) => (late = done)) : textOf('third')) })
    r.show({ ...FILE, path: 'b.ts', generation: 2 })
    expect(r.container.querySelector('pre')).toBeNull()
    r.show({ ...FILE, path: 'c.ts', generation: 3 })
    await r.settle()
    await act(async () => late(textOf('second')))
    await r.settle()
    expect(r.container.querySelector('pre')!.textContent).toBe('third')
  })

  it('what is not text is a card', async () => {
    await pane({
      file: { ...FILE, path: 'data/harbor.sqlite' },
      answer: (p) => {
        if (p.form) throw refused('notText')
        return { size: 6.2 * 1024 * 1024, revision: 'r', readOnly: 'notText' }
      },
    })
    expect(screen.getByText('6.2 MB. This is not text, and nothing here opens .sqlite files yet.')).toBeTruthy()
  })

  it('a file that is gone says so; it can be looked for again, or closed', async () => {
    let gone = true
    const r = await pane({
      answer: () => {
        if (gone) throw refused('notFound')
        return textOf('back')
      },
    })
    expect(screen.getByText('This file is gone')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Close it' }))
    expect(r.did).toEqual([['close', 3]])
    gone = false
    fireEvent.click(screen.getByRole('button', { name: 'Look again' }))
    await r.settle()
    expect(r.container.querySelector('pre')!.textContent).toBe('back')
  })

  it('what is on show stays while the connection is away, and is read again after it', async () => {
    let text = 'before'
    const r = await pane({ answer: () => textOf(text) })
    act(() => r.setClient(null))
    expect(r.container.querySelector('pre')!.textContent).toBe('before')
    text = 'after'
    act(() => r.setClient('new'))
    await r.settle()
    expect(r.container.querySelector('pre')!.textContent).toBe('after')
  })

  it('a read the connection dropped under says nothing: what is on show stays', async () => {
    let drop: (e: unknown) => void = nothing
    let drops = false
    const r = await pane({ answer: () => (drops ? new Promise((_, no) => (drop = no)) : textOf('before')) })
    drops = true
    act(() => r.setClient(null))
    act(() => r.setClient('new'))
    // As the client does: the pending calls fail before anybody is told that the connection is gone.
    await act(async () => drop(new ConnectionClosed()))
    await r.settle()
    expect(r.container.querySelector('pre')!.textContent).toBe('before')
  })

  it('keys given to a file, or put into it, are no terminal’s', async () => {
    const r = await pane({ answer: () => textOf('a') })
    focus.take(7)
    focusFile(3)
    expect(focus.terminal).toBeNull()
    focus.take(7)
    act(() => r.container.querySelector<HTMLElement>('.fbody')!.focus())
    expect(focus.terminal).toBeNull()
  })

  it('looking again is seen, and the keys stay in the pane', async () => {
    let answers: (() => void) | null = null
    let held = false
    const r = await pane({
      answer: () => {
        if (!held) throw refused('notFound')
        return new Promise((_, no) => (answers = () => no(refused('notFound'))))
      },
    })
    held = true
    const again = screen.getByRole('button', { name: 'Look again' })
    again.focus()
    fireEvent.click(again)
    expect(screen.getByText('Opening the file…')).toBeTruthy()
    expect(document.activeElement).toBe(r.container.querySelector('.fbody'))
    await act(async () => answers!())
    await r.settle()
    expect(screen.getByText('This file is gone')).toBeTruthy()
  })

  it('the line it was opened at is told in words too', async () => {
    const r = await pane({ file: { ...FILE, line: 2 }, answer: () => textOf('one\ntwo') })
    const body = r.container.querySelector('.fbody')!
    expect(document.getElementById(body.getAttribute('aria-describedby')!)!.textContent).toBe('Opened at line 2')
  })

  it('the window drawing itself again builds no text anew', async () => {
    const r = await pane({ answer: () => textOf('one\ntwo') })
    const join = vi.spyOn(Array.prototype, 'join')
    r.show({ ...FILE })
    expect(join.mock.contexts.filter((c) => (c as unknown[]).includes('one'))).toEqual([])
    join.mockRestore()
  })

  it('more lines than can be reached are left out, and the bar says so', async () => {
    const long = '\n'.repeat(1_000_010)
    const r = await pane({ file: { ...FILE, line: 1_000_005 }, bytes: () => long, answer: () => textOf('', { size: long.length, bytes: { token: 'n', length: long.length, cut: false } } as Partial<FilesReadResult>) })
    expect(r.container.querySelector('.said')!.textContent).toBe('Only the first 1,000,000 lines')
    // Its line is one of those left out: no other is marked for it.
    expect(r.container.querySelector('.at')).toBeNull()
  }, 30_000)

  it('in an overlay its bar moves it to a tab and closes it; a file shown in part says so', async () => {
    const r = await pane({ held: 'over', answer: () => textOf('part', { size: 40 * 1024 * 1024, bytes: { token: 'part', length: 4, cut: true } } as Partial<FilesReadResult>) })
    expect(screen.getByText('The first 4 bytes of 40 MB')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Move to a tab' }))
    fireEvent.click(screen.getByRole('button', { name: 'Close retry.ts' }))
    expect(r.did).toEqual([['tab', 3], ['close', 3]])
  })

  it('a guest sees only that a file is open', async () => {
    const r = await pane({ guest: true, answer: () => textOf('secret') })
    expect(screen.getByText('The host has a file open here')).toBeTruthy()
    expect(r.calls).toEqual([])
  })
})

it('the person types in a terminal here only while it has the window’s keys', () => {
  const shell = document.createElement('div')
  shell.dataset.terminal = '4'
  const [keys, other] = [document.createElement('textarea'), document.createElement('input')]
  shell.append(keys)
  document.body.append(shell, other)
  focus.take(4)
  keys.focus()
  expect([typesIn(4), typesIn(5)]).toEqual([true, false])
  // A search field, a dialog: the terminal is still the one on show, but not what they type in.
  other.focus()
  expect(typesIn(4)).toBe(false)
  keys.focus()
  focus.off()
  expect(typesIn(4)).toBe(false)
  shell.remove()
  other.remove()
})
