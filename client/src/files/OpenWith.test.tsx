// "Open with…": what the daemon offers, what is chosen before the person does anything, and what is sent.

import { ProtocolError } from '@agentloft/sdk/client.ts'
import type { FileInfo, FilesOpenersResult } from '@agentloft/sdk/protocol.gen.ts'
import { act, cleanup, fireEvent, screen } from '@testing-library/react'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { renderInApp } from '../../test/app.tsx'
import { WinContext, type Win } from '../context.ts'
import { Toasts } from '../ui/toast.tsx'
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
const SVG: FilesOpenersResult = { openers: [{ opener: PICTURE, title: 'Pictures' }, { opener: EDITOR, title: 'Editor' }, { opener: opener('dev.x', 'x'), title: 'X', plugin: 'Vectors' }], now: PICTURE, kind: '.svg' }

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

  it('a refusal stays in the dialog, which can be sent again', async () => {
    const r = await dialog({ refuse: new ProtocolError('badParams', 'that does not open this file here now') })
    await submit()
    expect(screen.getByRole('alert').textContent).toContain('that does not open this file here now')
    expect(r.closed()).toBe(0)
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Open' }).disabled).toBe(false)
  })

  it('a file by its whole name, a file of no kind, and one nothing opens', async () => {
    await dialog({ file: { path: 'Makefile' }, offers: { ...SVG, kind: 'Makefile' } })
    expect(screen.getByRole('checkbox', { name: 'Always open files named Makefile this way' })).toBeTruthy()
    cleanup()
    await dialog({ offers: { openers: SVG.openers, now: PICTURE } })
    expect(screen.queryByRole('checkbox')).toBeNull()
    cleanup()
    await dialog({ offers: { openers: [], now: { kind: 'card' }, kind: '.svg' } })
    expect(screen.getByText('No plugin that is on in this project opens this file.')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Open' })).toBeNull()
  })
})
