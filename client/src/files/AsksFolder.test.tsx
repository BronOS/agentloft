// A file outside the project: core asks about its folder before anything of the file is read, and asks again, in other
// words, before one there is changed.

import { ProtocolError } from '@agentloft/sdk/client.ts'
import type { FileInfo, FileOpener } from '@agentloft/sdk/protocol.gen.ts'
import { act, cleanup, fireEvent, screen } from '@testing-library/react'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { renderInApp, tab } from '../../test/app.tsx'
import { WinContext, type Win } from '../context.ts'
import { documentsOf } from './documents.ts'
import { FilePane, loadOwners } from './FilePane.tsx'
import { FileNotice } from './Unsaved.tsx'

beforeAll(() => loadOwners())
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const FILE: FileInfo = { id: 3, project: 'p1', path: '/srv/notes/a.md', opener: { kind: 'card' }, preview: false, generation: 1, asks: '/srv/notes' }
const settle = () => act(async () => void (await new Promise((done) => setTimeout(done, 5))))

function pane(now: FileOpener = { kind: 'card' }, file = FILE, allow: () => unknown = () => ({})) {
  const files = [file]
  const actions = { closeFile: vi.fn(), openFileWith: vi.fn(() => Promise.resolve()) }
  const win = { files: new Map([[3, file]]), tabs: new Map([[7, tab(7, 'claude')]]), views: new Map(), guest: false, actions } as unknown as Win
  const r = renderInApp(
    <WinContext.Provider value={win}>
      <FilePane file={3} />
    </WinContext.Provider>,
    {
      live: true,
      files,
      answer: (m) => {
        if (m === 'folders.allow') {
          const said = allow()
          files[0] = { ...FILE, asks: undefined, generation: 2 } as unknown as FileInfo
          return said
        }
        return m === 'files.openers' ? { openers: [], now } : {}
      },
    },
  )
  return { ...r, actions }
}

describe('a file in a folder nobody has allowed', () => {
  it('is asked about in its place, and not read', async () => {
    const r = pane()
    await settle()
    expect(screen.getByText(/Show files from \/srv\/notes in/)).toBeTruthy()
    expect(r.calls).toEqual([])
    expect(screen.queryByRole('button', { name: 'Open with…' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Close it' }))
    expect(r.actions.closeFile).toHaveBeenCalledWith(3)
  })

  it('says which agent asks', () => {
    pane(undefined, { ...FILE, openedBy: 7 })
    expect(screen.getByText(/claude wants to show you a\.md from there/)).toBeTruthy()
  })

  it('is allowed for showing alone, and then opens as the person chose for its kind', async () => {
    const vim: FileOpener = { kind: 'command', argv: ['vim', '{file}'] }
    const r = pane(vim)
    fireEvent.click(screen.getByRole('button', { name: 'Show this folder' }))
    await settle()
    expect(r.calls[0]).toEqual({ method: 'folders.allow', params: { project: 'p1', folder: '/srv/notes', change: false } })
    expect(r.actions.openFileWith).toHaveBeenCalledWith({ file: 3, generation: 2 }, { opener: vim, place: 'tab', always: false })
  })

  it('stays as it is when the daemon says no', async () => {
    const r = pane(undefined, FILE, () => {
      throw new ProtocolError('refused', 'no')
    })
    fireEvent.click(screen.getByRole('button', { name: 'Show this folder' }))
    await settle()
    expect(r.actions.openFileWith).not.toHaveBeenCalled()
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Show this folder' }).disabled).toBe(false)
  })
})

it('a first change there is asked about in its own words, and the text can be taken back', async () => {
  const f = { ...FILE, asks: undefined, generation: 2 } as unknown as FileInfo
  const facts = { size: 3, revision: 'r', text: { utf8: true, lineEnds: 'lf', bom: false }, showOnly: '/srv/notes' }
  vi.stubGlobal('fetch', async () => new Response('old'))
  const allow = vi.fn()
  const r = renderInApp(<div />, {
    live: true,
    files: [f],
    projects: [],
    answer: (m, p) => {
      if (m === 'files.save') throw new ProtocolError('refused', 'no', undefined, undefined, 'showOnly')
      return m === 'files.read' ? { ...facts, ...((p as { form?: string }).form ? { bytes: { token: 't', length: 3, cut: false } } : {}) } : {}
    },
  })
  const docs = documentsOf(r.session)
  const shown: string[] = []
  const page = docs.open(f, true, { change: (t) => void shown.push(t), flush: async () => {} })
  const { at } = (await docs.text(f, true, new AbortController().signal, () => {})) as { at: number }
  page.edited('new', at)
  docs.save(f)
  await settle()
  const doc = docs.view(f)!
  renderInApp(<FileNotice f={f} doc={doc} docs={docs} live compare={() => {}} close={() => {}} project="harbor" allow={allow} />)
  expect(screen.getByText('Let harbor change files in /srv/notes?')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Allow changes' }))
  expect(allow).toHaveBeenCalledWith('/srv/notes')
  fireEvent.click(screen.getByRole('button', { name: 'Undo my changes' }))
  expect(shown.at(-1)).toBe('old')
  expect(docs.view(f)?.unsaved).toBe(false)
})
