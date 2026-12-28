// Settings › Files: what opens each kind, why, and what the person changes.

import { ProtocolError } from '@agentloft/sdk/client.ts'
import type { FileType, FileTypes, NamedOpener } from '@agentloft/sdk/protocol.gen.ts'
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { renderInApp } from '../../test/app.tsx'
import { Toasts } from '../ui/toast.tsx'
import Files, { kindOf } from './Files.tsx'
import { finds, PAGES } from './Settings.tsx'

beforeAll(() => {
  // happy-dom has no modal dialogs.
  HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
    this.setAttribute('open', '')
  }
})
afterEach(cleanup)

const named = (title: string, plugin = 'agentloft.editor') => ({ opener: { kind: 'plugin', plugin, opener: title.toLowerCase() } as const, title })
const EDITOR = named('Editor')
const PICTURES = named('Pictures')
const CSV = named('Tables', 'dev.tables')
const NVIM: NamedOpener = { opener: { kind: 'command', argv: ['nvim', '{file}'] }, title: 'nvim' }
const SYSTEM = { opener: { kind: 'system' } as const, title: 'System app' }
const type = (kind: string, over: Partial<FileType> = {}): FileType => ({ kind, now: EDITOR, place: 'tab', openers: [EDITOR], ...over })
const TYPES: FileTypes = {
  others: type('*'),
  types: [
    type('.csv', { now: CSV, by: 'install', below: EDITOR, openers: [CSV, EDITOR] }),
    type('.png', { now: PICTURES, by: 'install', openers: [PICTURES, EDITOR] }),
    type('.sh', { now: NVIM, place: 'overlay', by: 'person', choice: NVIM, below: EDITOR }),
  ],
  system: false,
}

const plugin = (id: string, name: string, kind: 'bundled' | 'linked') => ({ id, name, version: '1.0.0', source: { kind, path: '/x' }, on: [] })
const plugins = [plugin('agentloft.editor', 'Editor', 'bundled'), plugin('dev.tables', 'Tables', 'linked')] as never

async function page(types: FileTypes = TYPES, set: (p: unknown) => unknown = () => types) {
  const r = renderInApp(
    <>
      <Files />
      <Toasts />
    </>,
    { plugins, answer: (m, p) => (m === 'files.setType' ? set(p) : types) },
  )
  await act(async () => {})
  const sent = () => r.calls.filter((c) => c.method === 'files.setType').map((c) => c.params)
  return { ...r, sent }
}
const select = (name: string) => screen.getByRole<HTMLSelectElement>('combobox', { name })
const names = (name: string) => within(select(name)).getAllByRole('option').map((o) => o.textContent)
const rowOf = (kind: string) => document.querySelector<HTMLElement>(`[data-kind="${kind}"]`)!
const submit = () => act(async () => void fireEvent.submit(document.querySelector('form')!))
const pick = (name: string, option: string) => {
  const o = within(select(name)).getByRole<HTMLOptionElement>('option', { name: option })
  return act(async () => void fireEvent.change(select(name), { target: { value: o.value } }))
}

describe('Settings › Files', () => {
  it('says of each kind what opens it, why, and what would without that', async () => {
    await page()
    expect(rowOf('*').textContent).toContain('A type that is not in the list below')
    expect(rowOf('.csv').textContent).toContain('Set when Tables was installed. Before it: Editor')
    expect(rowOf('.png').textContent).toContain('Comes with agentloft')
    expect(rowOf('.sh').textContent).toContain('Your choice. Without it: Editor')
    expect(select('.sh opens with').selectedOptions[0]!.textContent).toBe('nvim {file}')
    expect(select('.sh opens where').value).toBe('overlay')
    // Only what the person chose can be taken back; the editor shows a picture only as text.
    expect(screen.getAllByRole('button', { name: /^Remove your choice/ })).toHaveLength(1)
    expect(names('.png opens with')).toEqual(['Pictures', 'Editor (as text)', 'nvim {file}', 'A command…'])
    expect(names('Every other file opens with')).toEqual(['Editor', 'nvim {file}', 'A command…'])
  })

  it('a change of the opener or the place is the person’s choice from now on', async () => {
    const r = await page()
    await pick('.csv opens with', 'Editor (as text)')
    await pick('.png opens where', 'In an overlay')
    expect(r.sent()).toEqual([
      { kind: '.csv', choice: { opener: EDITOR.opener, place: 'tab' } },
      { kind: '.png', choice: { opener: PICTURES.opener, place: 'overlay' } },
    ])
  })

  it('a choice taken back says what opens it again, and the keys stay in the row', async () => {
    const without = { ...TYPES, types: [...TYPES.types.slice(0, 2), type('.sh', { by: 'install' })] }
    const r = await page(TYPES, () => without)
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: 'Remove your choice for .sh' })))
    expect(r.sent()).toEqual([{ kind: '.sh' }])
    expect(screen.getByText('.sh files open with Editor again')).toBeTruthy()
    await act(() => new Promise((done) => requestAnimationFrame(() => done(undefined))))
    expect(document.activeElement).toBe(select('.sh opens with'))
  })

  it('a choice that cannot be used here says so, and can still be taken back', async () => {
    const away = { ...TYPES, types: [type('.pdf', { now: SYSTEM, by: 'person', choice: SYSTEM, below: EDITOR }), type('.csv', { by: 'install', choice: CSV })] }
    await page(away)
    expect(rowOf('.pdf').textContent).toContain('Your choice, in the desktop app on agentloft’s computer. Elsewhere, as in this window: Editor')
    expect(rowOf('.csv').textContent).toContain('Your choice, Tables, cannot be used now')
    expect(screen.getAllByRole('button', { name: /^Remove your choice/ })).toHaveLength(2)
    // Its place is the stand-in's: set here, it would put the stand-in in the choice's stead.
    expect(select('.csv opens where').disabled).toBe(true)
    expect(select('Every other file opens where').disabled).toBe(false)
    // Offered only where there is one.
    expect(names('.csv opens with')).not.toContain('System app')
    cleanup()
    await page({ ...away, system: true, types: [type('.pdf', { now: SYSTEM, by: 'person', choice: SYSTEM })] })
    expect(select('.pdf opens with').selectedOptions[0]!.textContent).toBe('System app')
    expect(screen.queryByRole('combobox', { name: '.pdf opens where' })).toBeNull()
  })

  it('a type is added with a command, which is checked where it is typed', async () => {
    const r = await page()
    fireEvent.click(screen.getByRole('button', { name: 'Add a type' }))
    await submit()
    expect(screen.getByRole('alert').textContent).toBe('Which type? For example .sh')
    expect(document.activeElement).toBe(screen.getByLabelText('File type'))
    fireEvent.change(screen.getByLabelText('File type'), { target: { value: '*.log' } })
    expect(screen.getByText('For .log files.')).toBeTruthy()
    fireEvent.change(screen.getByLabelText('Command'), { target: { value: 'less' } })
    await submit()
    expect(screen.getByRole('alert').textContent).toContain('Write {file} where the path goes')
    expect(document.activeElement).toBe(screen.getByLabelText('Command'))
    fireEvent.change(screen.getByLabelText('Command'), { target: { value: 'less -R {file}' } })
    await submit()
    expect(r.sent()).toEqual([{ kind: '.log', choice: { opener: { kind: 'command', argv: ['less', '-R', '{file}'] }, place: 'overlay' } }])
    expect(document.querySelector('dialog')).toBeNull()
  })

  it('“A command…” asks for a command for that row, and a refusal stays in the dialog', async () => {
    const r = await page(TYPES, () => {
      throw new ProtocolError('badParams', 'that command is too long')
    })
    await pick('.csv opens with', 'A command…')
    expect(screen.getByText('Open .csv with a command')).toBeTruthy()
    expect(screen.queryByLabelText('File type')).toBeNull()
    fireEvent.change(screen.getByLabelText('Command'), { target: { value: 'visidata {file}' } })
    await act(async () => void fireEvent.submit(document.querySelector('form')!))
    expect(r.sent()).toHaveLength(1)
    expect(screen.getByRole('alert').textContent).toContain('that command is too long')
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(select('.csv opens with').selectedOptions[0]!.textContent).toBe('Tables')
  })

  it('after “Add” the keys are in the kind’s row, however a plugin spells it', async () => {
    const makefile = { ...TYPES, types: [...TYPES.types, type('Makefile')] }
    await page(makefile)
    for (const [open, kind] of [
      [() => pick('Makefile opens with', 'A command…'), null],
      [() => act(async () => void fireEvent.click(screen.getByRole('button', { name: 'Add a type' }))), 'MAKEFILE'],
    ] as const) {
      await open()
      if (kind) fireEvent.change(screen.getByLabelText('File type'), { target: { value: kind } })
      fireEvent.change(screen.getByLabelText('Command'), { target: { value: 'nvim {file}' } })
      await submit()
      await act(() => new Promise((done) => requestAnimationFrame(() => done(undefined))))
      expect(document.activeElement).toBe(select('Makefile opens with'))
      act(() => (document.activeElement as HTMLElement).blur())
    }
  })

  it('a kind is an ending or a whole name', () => {
    for (const [typed, kind] of [['sh', '.sh'], [' .sh ', '.sh'], ['*.d.ts', '.d.ts'], ['.env', '.env'], ['Makefile', 'Makefile'], ['package.json', 'package.json'], ['', ''], ['.', ''], ['*.', '']]) {
      expect(kindOf(typed!), typed).toBe(kind)
    }
  })

  it('the settings’ search finds it', () => {
    const files = PAGES.find((p) => p.id === 'files')!
    for (const q of ['files', 'file type', 'what opens', 'command', 'system app', 'editor']) {
      expect([files.label, ...files.finds].some((f) => finds(f, q)), q).toBe(true)
    }
  })
})
