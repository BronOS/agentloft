// "Open with…": what the daemon offers, what is chosen before the person does anything, and what is sent.

import { ProtocolError } from '@agentloft/sdk/client.ts'
import type { FileInfo, FileOpener, FilesOpenersResult } from '@agentloft/sdk/protocol.gen.ts'
import { act, cleanup, fireEvent, screen } from '@testing-library/react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { renderInApp } from '../../test/app.tsx'
import { WinContext, type Win } from '../context.ts'
import { Toasts } from '../ui/toast.tsx'
import { Documents } from './documents.ts'
import type { Held } from './FileBar.tsx'
import OpenWith from './OpenWith.tsx'

// The desktop app's bridge: what it was asked to open, and what it says.
const app = vi.hoisted(() => ({ opened: [] as string[], refuse: null as Error | null }))
vi.mock('@agentloft/sdk/bridge.ts', () => {
  const bridge = {
    platform: 'mac',
    openInSystem: async (project: string, path: string) => {
      if (app.refuse) throw app.refuse
      app.opened.push(`${project} ${path}`)
    },
    reveal: async () => {},
  }
  return { bridge, appWindow: bridge, remoteWindow: null }
})
beforeEach(() => void ((app.opened.length = 0), (app.refuse = null)))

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
    const passing = vi.spyOn(Documents.prototype, 'passing').mockImplementation(() => new Promise<boolean>((r) => void (saving.done = () => r(true))))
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

  it('a command typed there is split as typed, and checked first', async () => {
    const r = await dialog({ offers: { ...SVG, kind: '.svg' } })
    const field = screen.getByRole<HTMLInputElement>('textbox', { name: 'Command' })
    for (const [line, says] of [
      ['', 'Type a command.'],
      ['nvim', 'Write {file} where the path goes, as a word of its own: nvim {file}'],
      ['nvim --open={file}', 'Write {file} where the path goes, as a word of its own: nvim {file}'],
      ['./nvim {file}', 'Write the program’s name alone, or its whole path from /'],
      ['{file}', 'Begin with the program: nvim {file}'],
      ["nvim '{file}", 'A single quote is not closed.'],
    ]) {
      fireEvent.click(radio(/^A command/))
      if (line) fireEvent.change(field, { target: { value: line } })
      await submit()
      expect(screen.getByRole('alert').textContent, line).toBe(says)
      expect(field.getAttribute('aria-invalid')).toBe('true')
      expect(document.activeElement).toBe(field)
    }
    expect(r.sent).toEqual([])
    fireEvent.change(field, { target: { value: `nvim -c 'set ro' {file}` } })
    expect(screen.queryByRole('alert')).toBeNull()
    fireEvent.click(screen.getByRole('checkbox', { name: 'Always open .svg files this way' }))
    await submit()
    expect(r.sent).toEqual([[{ file: 3, generation: 4 }, { opener: { kind: 'command', argv: ['nvim', '-c', 'set ro', '{file}'] }, place: 'tab', always: true }]])
    expect(screen.getByText(".svg files open with nvim -c 'set ro' {file} from now on")).toBeTruthy()
  })

  it('the person’s own commands are there with what they run, and a command’s tab asks by the path', async () => {
    const NVIM: FileOpener = { kind: 'command', argv: ['nvim', '{file}'] }
    const r = await dialog({ offers: { openers: [...SVG.openers, { opener: NVIM, title: 'nvim', kind: '.svg' }], now: NVIM }, file: { id: undefined, generation: undefined, opener: undefined } as unknown as Partial<FileInfo> })
    expect(r.calls).toEqual([{ method: 'files.openers', params: { project: 'p1', path: 'docs/logo.svg' } }])
    expect(radio(/^nvim/).checked).toBe(true)
    expect(screen.getByText('Your command: nvim {file}, opens .svg files now')).toBeTruthy()
    await submit()
    expect(r.sent).toEqual([[{ project: 'p1', path: 'docs/logo.svg' }, { opener: NVIM, place: 'tab', always: false }]])
  })

  it('a command and the system’s app are not started over text that is not saved', async () => {
    const view = vi.spyOn(Documents.prototype, 'view').mockReturnValue({ unsaved: true, conflict: null } as unknown as ReturnType<Documents['view']>)
    try {
      const r = await dialog()
      fireEvent.change(screen.getByRole('textbox', { name: 'Command' }), { target: { value: 'nvim {file}' } })
      await submit()
      expect(screen.getByRole('alert').textContent).toContain('What you typed in logo.svg is not saved')
      expect(r.sent).toEqual([])
      // A plugin's opener takes the text along.
      fireEvent.click(radio(/^Editor/))
      await submit()
      expect(r.sent).toHaveLength(1)
    } finally {
      view.mockRestore()
    }
  })

  it('the system’s app opens it by its project and path, and is the choice from now on only once it did', async () => {
    const SYSTEM = { kind: 'system' } as const
    const offers = { ...SVG, openers: [...SVG.openers, { opener: SYSTEM, title: 'System app', kind: '.svg' }] }
    app.refuse = new Error('logo.svg could run something')
    const r = await dialog({ offers })
    fireEvent.click(radio(/^System app/))
    expect(screen.queryByRole('radio', { name: 'In a tab' })).toBeNull()
    fireEvent.click(screen.getByRole('checkbox', { name: 'Always open .svg files this way' }))
    await submit()
    expect(screen.getByRole('alert').textContent).toContain('logo.svg could run something')
    expect(r.sent).toEqual([])
    app.refuse = null
    await submit()
    expect(app.opened).toEqual(['p1 docs/logo.svg'])
    expect(r.sent).toEqual([[{ file: 3, generation: 4 }, { opener: SYSTEM, place: 'tab', always: true }]])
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
    // Still, the person may have a program for it.
    await dialog({ offers: { openers: [], now: { kind: 'card' } } })
    expect(screen.getByText('No plugin that is on in this project opens this file.')).toBeTruthy()
    expect(radio(/^A command/).checked).toBe(true)
  })
})
