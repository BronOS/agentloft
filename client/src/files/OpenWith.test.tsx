// "Open with…": what the daemon offers, what is chosen before the person does anything, and what is sent.

import { ProtocolError } from '@agentloft/sdk/client.ts'
import type { FileInfo, FilesOpenersResult } from '@agentloft/sdk/protocol.gen.ts'
import { act, cleanup, fireEvent, screen } from '@testing-library/react'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { renderInApp } from '../../test/app.tsx'
import { WinContext, type Win } from '../context.ts'
import { Toasts } from '../ui/toast.tsx'
import { Documents } from './documents.ts'
import type { Held } from './FileBar.tsx'
import OpenWith from './OpenWith.tsx'

beforeAll(() => {
  // happy-dom has no modal dialogs.
  HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
    this.setAttribute('open', '')
  }
})
afterEach(cleanup)

const opener = (plugin: string, id: string) => ({ kind: 'plugin', plugin, opener: id }) as const
const PICTURE = opener('agentloft.editor', 'picture')
const EDITOR = opener('agentloft.editor', 'editor')
const FILE: FileInfo = { id: 3, project: 'p1', path: 'docs/logo.svg', opener: PICTURE, preview: true, generation: 4 }
const SVG: FilesOpenersResult = { openers: [{ opener: PICTURE, title: 'Pictures', kind: '.svg' }, { opener: EDITOR, title: 'Editor', kind: '.svg' }, { opener: opener('dev.x', 'x'), title: 'X', plugin: 'Vectors', kind: '.min.svg' }], now: PICTURE }
const kinds = (kind?: string): FilesOpenersResult => ({ ...SVG, openers: SVG.openers.map((o) => ({ opener: o.opener, title: o.title, ...(kind === undefined ? {} : { kind }) })) })

async function dialog(o: { offers?: FilesOpenersResult; file?: Partial<FileInfo>; held?: Held; refuse?: Error } = {}) {
  const sent: unknown[] = []
  let closed = 0
  const openFileWith = async (...a: unknown[]) => {
    sent.push(a)
    if (o.refuse) throw o.refuse
  }
  const r = renderInApp(
    <WinContext.Provider value={{ actions: { openFileWith } } as unknown as Win}>
      <OpenWith f={{ ...FILE, ...o.file }} held={o.held ?? 'tab'} onClose={() => void closed++} />
      <Toasts />
    </WinContext.Provider>,
    { answer: () => o.offers ?? SVG },
  )
  await act(async () => {})
  return { ...r, sent, closed: () => closed }
}
const radio = (name: RegExp) => screen.getByRole<HTMLInputElement>('radio', { name })
const submit = () => act(async () => void fireEvent.submit(document.querySelector('form')!))

describe('Open with…', () => {
  it('begins at what shows the file now, with the keys on it, and says what opens such files', async () => {
    const r = await dialog({ file: { opener: EDITOR }, held: 'over' })
    expect(r.calls).toEqual([{ method: 'files.openers', params: { file: 3, generation: 4 } }])
    expect(radio(/^Editor/).checked).toBe(true)
    expect(document.activeElement).toBe(radio(/^Editor/))
    expect(radio(/^In an overlay/).checked).toBe(true)
    expect(screen.getByText('Comes with agentloft, opens .svg files now')).toBeTruthy()
    expect(screen.getByText('From the plugin Vectors')).toBeTruthy()
  })

  it('opens it so once, or always, and then says so', async () => {
    const r = await dialog()
    fireEvent.click(radio(/^Editor/))
    await submit()
    expect(r.sent).toEqual([[{ file: 3, generation: 4 }, { opener: EDITOR, place: 'tab', always: false }]])
    expect(r.closed()).toBe(1)
    expect(document.querySelector('.al-toast')).toBeNull()
    cleanup()
    const s = await dialog()
    fireEvent.click(radio(/^Editor/))
    fireEvent.click(radio(/^In an overlay/))
    fireEvent.click(screen.getByRole('checkbox', { name: 'Always open .svg files this way' }))
    await submit()
    expect(s.sent).toEqual([[{ file: 3, generation: 4 }, { opener: EDITOR, place: 'overlay', always: true }]])
    expect(screen.getByText('.svg files open with Editor from now on')).toBeTruthy()
  })

  it('says for each opener which files the choice is for', async () => {
    await dialog({ file: { path: 'docs/logo.min.svg' } })
    expect(screen.getByRole('checkbox', { name: 'Always open .svg files this way' })).toBeTruthy()
    fireEvent.click(radio(/^X/))
    expect(screen.getByRole('checkbox', { name: 'Always open .min.svg files this way' })).toBeTruthy()
  })

  it('a file in a split or a panel stays where it is', async () => {
    for (const [held, words] of [['tab', 'In a tab'], ['cell', 'Here'], ['panel', 'Here']] as const) {
      await dialog({ held })
      expect(radio(new RegExp(`^${words}$`)).checked, held).toBe(true)
      cleanup()
    }
  })

  it('cancelled while the text is still being saved, it opens nothing', async () => {
    const saving: { done?: () => void } = {}
    const passing = vi.spyOn(Documents.prototype, 'passing').mockImplementation(() => new Promise<void>((r) => void (saving.done = r)))
    try {
      const r = await dialog()
      fireEvent.click(radio(/^Editor/))
      await submit()
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
      await act(async () => saving.done!())
      expect(r.sent).toEqual([])
      expect(r.closed()).toBe(1)
    } finally {
      passing.mockRestore()
    }
  })

  it('a refusal stays in the dialog, which can be sent again', async () => {
    const r = await dialog({ refuse: new ProtocolError('badParams', 'that does not open this file here now') })
    await submit()
    expect(screen.getByRole('alert').textContent).toContain('that does not open this file here now')
    expect(r.closed()).toBe(0)
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Open' }).disabled).toBe(false)
  })

  it('a file by its whole name, a file of no kind, and one nothing opens', async () => {
    await dialog({ file: { path: 'Makefile' }, offers: kinds('Makefile') })
    expect(screen.getByRole('checkbox', { name: 'Always open files named Makefile this way' })).toBeTruthy()
    cleanup()
    // An ending too: prod.env follows it.
    await dialog({ file: { path: '.env' }, offers: kinds('.env') })
    expect(screen.getByRole('checkbox', { name: 'Always open .env files this way' })).toBeTruthy()
    cleanup()
    await dialog({ offers: kinds() })
    expect(screen.queryByRole('checkbox')).toBeNull()
    cleanup()
    await dialog({ offers: { openers: [], now: { kind: 'card' } } })
    expect(screen.getByText('No plugin that is on in this project opens this file.')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Open' })).toBeNull()
  })
})
