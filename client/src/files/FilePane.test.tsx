import { ProtocolError } from '@agentloft/sdk/client.ts'
import type { FileInfo, FilesReadResult } from '@agentloft/sdk/protocol.gen.ts'
import { act, cleanup, fireEvent, screen } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { renderInApp } from '../../test/app.tsx'
import { WinContext, type Win } from '../context.ts'
import type { Held } from './FileBar.tsx'
import { FilePane } from './FilePane.tsx'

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
async function pane(o: { file?: FileInfo; held?: Held; guest?: boolean; answer(p: { generation: number; form?: string }): unknown }) {
  vi.stubGlobal('fetch', async (url: string) => new Response(decodeURIComponent(url.slice(3))))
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
    // Its tab closes it; the bar has no button that does nothing yet.
    expect(screen.queryAllByRole('button')).toEqual([])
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
