import type { AgentInfo, MenuEntry, Settings, Shortcut } from '@agentloft/sdk/protocol.gen.ts'
import { parse, type Where } from '@agentloft/sdk/keymap.ts'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { renderInApp } from '../../test/app.tsx'
import { currentRoute } from '../router.ts'
import { setWhere, where } from '../keys.ts'
import { EntryDialog } from './EntryDialog.tsx'
import { ShortcutField, verdict } from './ShortcutField.tsx'

const start = where()

afterEach(cleanup)

const sc = (c: string): Shortcut => parse(c)
const QUICK = { entry: 'quick', shortcut: sc('Ctrl+Backquote') }
const linux: Where = { mac: false, desktop: true, preset: 'ctrl', otherPreset: 'cmd', entries: [QUICK], overlay: 'none' }
const mac: Where = { ...linux, mac: true, preset: 'cmd', otherPreset: 'ctrl' }
const labels: Record<string, string> = { quick: 'Quick terminal', lazygit: 'lazygit', logs: 'Logs' }
const labelOf = (id: string) => labels[id] ?? id
const one = (c: string, w = linux) => verdict(sc(c), w, { self: 'new', labelOf })
const titles = (v: ReturnType<typeof verdict>) => v.notes.map((n) => `${n.tone}: ${n.title}`)

describe('a shortcut tells its conflicts', () => {
  it('Space, a bare key, Ctrl+C, D or Z and another entry’s key turn Save off', () => {
    expect(one('Space')).toMatchObject({ block: true, notes: [{ tone: 'error', title: 'Space alone is never a shortcut' }] })
    expect(one('KeyG')).toMatchObject({ block: true, notes: [{ title: 'G alone would stop you typing it' }] })
    expect(one('Shift+KeyG')).toMatchObject({ block: true, notes: [{ title: 'Shift+G alone would stop you typing it' }] })
    for (const k of ['C', 'D', 'Z']) {
      expect(one(`Ctrl+Key${k}`)).toMatchObject({ block: true, notes: [{ tone: 'error', title: `Ctrl+${k} always reaches the program` }] })
    }
    const taken = one('Ctrl+Backquote')
    expect(taken.block).toBe(true)
    expect(titles(taken)).toContain('error: Ctrl+` is “Quick terminal”’s')
    // ⌘ is not stored where it is not the main key.
    expect(one('Meta+KeyL').block).toBe(true)
  })

  it('a core, plain Ctrl or browser key only warns', () => {
    const core = one('Ctrl+Shift+KeyD')
    expect(core.block).toBe(false)
    expect(titles(core)).toContain('warn: Ctrl+Shift+D is “Split right”')
    const ctrl = one('Ctrl+KeyR')
    expect(ctrl.block).toBe(false)
    expect(ctrl.notes[0]).toMatchObject({ tone: 'warn', title: 'Programs will no longer get Ctrl+R' })
    expect(ctrl.notes[0]!.text).toContain('searches the history')
    const kept = one('Ctrl+KeyN')
    expect(kept.block).toBe(false)
    expect(titles(kept)).toContain('info: A browser keeps Ctrl+N')
    expect(one('Ctrl+Alt+KeyG')).toEqual({ block: false, notes: [] })
  })

  it('records what is pressed, in this device’s words, and says when it is free', () => {
    const onChange = vi.fn()
    const { rerender } = render(<ShortcutField value={null} onChange={onChange} where={linux} verdict={{ block: false, notes: [] }} />)
    const field = screen.getByRole('button', { name: /^Shortcut/ })
    fireEvent.keyDown(field, { code: 'ControlLeft', key: 'Control', ctrlKey: true })
    expect(onChange).not.toHaveBeenCalled()
    fireEvent.keyDown(field, { code: 'KeyG', key: 'g', ctrlKey: true, altKey: true })
    expect(onChange).toHaveBeenLastCalledWith(sc('Ctrl+Alt+KeyG'))
    // A Russian layout records the same place.
    fireEvent.keyDown(field, { code: 'KeyG', key: 'п', ctrlKey: true, altKey: true })
    expect(onChange).toHaveBeenLastCalledWith(sc('Ctrl+Alt+KeyG'))
    rerender(<ShortcutField value={sc('Ctrl+Alt+KeyG')} onChange={onChange} where={linux} verdict={{ block: false, notes: [] }} />)
    expect(field.textContent).toBe('Ctrl+Alt+G')
    expect(screen.getByText('Ctrl+Alt+G is free')).toBeTruthy()
    fireEvent.keyDown(field, { code: 'Backspace', key: 'Backspace' })
    expect(onChange).toHaveBeenLastCalledWith(null)
  })
})

describe('a shortcut tells its other devices', () => {
  it('a key that clashes only on the other kind of device warns and names it', () => {
    const v = verdict(sc('Meta+KeyL'), mac, { self: 'new', labelOf })
    expect(v.block).toBe(false)
    expect(v.notes).toEqual([
      {
        tone: 'warn',
        title: 'On Linux and other computers',
        text: 'With the Ctrl keys this is Ctrl+L, which clears the screen in a shell.',
      },
    ])
    // ⌘D on a Mac is no key under the Ctrl keys: told, not refused.
    const d = verdict(sc('Meta+KeyD'), mac, { self: 'new', labelOf })
    expect(d.block).toBe(false)
    expect(d.notes.map((n) => n.text)).toContain('With the Ctrl keys this is Ctrl+D, which always reaches the program: there this entry has no key.')
  })

  it('a stored ⌘ shows as this device’s main key', () => {
    render(<ShortcutField value={sc('Meta+KeyL')} onChange={vi.fn()} where={linux} verdict={{ block: false, notes: [] }} />)
    expect(screen.getByRole('button', { name: /^Shortcut/ }).textContent).toBe('Ctrl+L')
    cleanup()
    render(<ShortcutField value={sc('Meta+KeyL')} onChange={vi.fn()} where={mac} verdict={{ block: false, notes: [] }} />)
    expect(screen.getByRole('button', { name: /^Shortcut/ }).textContent).toBe('⌘L')
  })
})

const agents: AgentInfo[] = [
  {
    id: 'claude',
    plugin: 'agentloft.claude',
    label: 'Claude',
    mark: 'C',
    state: 'ready',
    refuses: [],
    isolated: true,
    replies: true,
    efforts: [
      { id: 'default', label: 'Default' },
      { id: 'high', label: 'High' },
      { id: 'max', label: 'Max' },
    ],
    models: [
      { id: 'default', label: 'Default', efforts: [{ id: 'default', label: 'Default' }, { id: 'high', label: 'High' }, { id: 'max', label: 'Max' }] },
      { id: 'opus', label: 'Opus', efforts: [{ id: 'default', label: 'Default' }, { id: 'high', label: 'High' }, { id: 'max', label: 'Max' }] },
      { id: 'haiku', label: 'Haiku', efforts: [{ id: 'default', label: 'Default' }, { id: 'high', label: 'High' }] },
    ],
  },
]
const settings: Settings = {
  theme: 'hearth',
  scheme: 'system',
  termFont: 'Menlo',
  termSize: 13,
  cursorBlink: false,
  newTabMenu: [
    { id: 'shell', label: 'Shell', launch: { kind: 'shell' }, scope: 'all', place: 'tab' },
    { id: 'quick', label: 'Quick terminal', launch: { kind: 'shell' }, scope: 'all', place: 'overlay', shortcut: sc('Ctrl+Backquote') },
  ],
  newTabDefault: 'shell',
  switchToOpened: true,
  closeOnExit: 'success',
  askBeforeClose: 'whenRunning',
  closeButton: 'left',
  overlaySize: 80, browserPlace: 'panel', browserHome: '', roomMemberPlace: 'group', roomPauseAfter: 100,
  keyPreset: { mac: 'cmd', other: 'ctrl' },
  whenAppQuits: 'keep',
  pluginIndex: 'https://github.com/BronOS/agentloft-plugins',
  pluginKeys: [],
  newTabDismissed: [],
}
const answer = (m: string) => (m === 'agents.list' ? { agents } : undefined)

function dialogFor(entry: MenuEntry | null, onSave = vi.fn(), onRemove?: () => void) {
  renderInApp(<EntryDialog entry={entry} onClose={() => {}} onSave={onSave} {...(onRemove ? { onRemove } : {})} />, { settings, answer })
  return { dialog: screen.getByRole('dialog'), onSave }
}

describe('the entry dialog', () => {
  beforeAll(() => {
    HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
      this.setAttribute('open', '')
    }
  })
  beforeEach(() => setWhere(start))

  it('an effort the model lacks goes back to Default', async () => {
    const agent: MenuEntry = { id: 'a', label: 'Claude', launch: { kind: 'agent', agent: 'claude', model: 'opus', effort: 'max' }, scope: 'all', place: 'tab' }
    const { dialog, onSave } = dialogFor(agent)
    const effort = (await within(dialog).findByLabelText('Effort')) as HTMLSelectElement
    await waitFor(() => expect(effort.value).toBe('max'))
    fireEvent.change(within(dialog).getByLabelText('Model'), { target: { value: 'haiku' } })
    expect(effort.value).toBe('default')
    // Said where the person looks, not done quietly.
    expect(within(dialog).getByRole('status').textContent).toBe('Haiku has no Max effort, so it is back to Default.')
    // And saved so: no effort passed.
    await act(async () => fireEvent.click(within(dialog).getByRole('button', { name: 'Save' })))
    expect(onSave).toHaveBeenLastCalledWith(expect.objectContaining({ launch: { kind: 'agent', agent: 'claude', model: 'haiku' } }))
    // A model that has it leaves the effort alone.
    fireEvent.change(effort, { target: { value: 'high' } })
    fireEvent.change(within(dialog).getByLabelText('Model'), { target: { value: 'opus' } })
    expect(effort.value).toBe('high')
    expect(within(dialog).queryByRole('status')).toBeNull()
    await act(async () => fireEvent.click(within(dialog).getByRole('button', { name: 'Save' })))
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ launch: { kind: 'agent', agent: 'claude', model: 'opus', effort: 'high' } }))
  })

  it('each agent says why it would not start, and one whose plugin is gone stays as “no plugin”', async () => {
    const more: AgentInfo[] = [
      agents[0]!,
      { ...agents[0]!, id: 'codex', label: 'Codex', state: 'notInstalled' },
      { ...agents[0]!, id: 'pi', label: 'Pi', state: 'notApproved' },
    ]
    const kite: MenuEntry = { id: 'k', label: 'Kite', launch: { kind: 'agent', agent: 'kite' }, scope: 'all', place: 'tab' }
    renderInApp(<EntryDialog entry={kite} onClose={() => {}} onSave={() => {}} />, { settings, answer: (m: string) => (m === 'agents.list' ? { agents: more } : undefined) })
    const pick = (await screen.findByRole('combobox', { name: 'Agent' })) as HTMLSelectElement
    await waitFor(() => expect(pick.options.length).toBe(4))
    expect([...pick.options].map((o) => o.textContent)).toEqual(['Claude', 'Codex (not installed)', 'Pi (not approved yet)', 'kite (no plugin)'])
    expect(pick.value).toBe('kite')
  })

  it('an agent not installed: it can be saved, and the dialog says so with the way to Settings › Agents', async () => {
    const more: AgentInfo[] = [agents[0]!, { ...agents[0]!, id: 'codex', label: 'Codex', state: 'notInstalled' }]
    const entry: MenuEntry = { id: 'c', label: 'Codex', launch: { kind: 'agent', agent: 'codex' }, scope: 'all', place: 'tab' }
    let closed = 0
    renderInApp(<EntryDialog entry={entry} onClose={() => void closed++} onSave={() => {}} />, { settings, answer: (m: string) => (m === 'agents.list' ? { agents: more } : undefined) })
    const dialog = await screen.findByRole('dialog')
    await waitFor(() => expect(dialog.textContent).toContain('Codex is not installed on this computer'))
    expect(dialog.textContent).toContain('You can save the entry: it says “not installed” in the + menu until you install it. Its models show once it is found.')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Open Settings › Agents' }))
    expect(closed).toBe(1)
    expect(currentRoute()).toEqual({ page: 'settings', section: 'agents', sub: 'codex' })
  })

  it('a ready agent has no such notice', async () => {
    const { dialog } = dialogFor({ id: 'c', label: 'Claude', launch: { kind: 'agent', agent: 'claude' }, scope: 'all', place: 'tab' })
    await screen.findByRole('combobox', { name: 'Agent' })
    expect(dialog.textContent).not.toContain('is not installed')
  })

  it('size belongs to overlays', async () => {
    const lg: MenuEntry = { id: 'lg', label: 'lazygit', launch: { kind: 'command', argv: ['lazygit'] }, scope: 'all', place: 'tab' }
    const { dialog, onSave } = dialogFor(lg)
    expect(within(dialog).queryByRole('group', { name: 'Overlay size' })).toBeNull()
    fireEvent.click(within(dialog).getByRole('radio', { name: 'Overlay' }))
    const size = within(dialog).getByRole('group', { name: 'Overlay size' })
    expect(within(size).getAllByRole('radio').map((r) => r.parentElement?.textContent)).toEqual(['Default (90%)', '100', '90', '80', '70', '60'])
    fireEvent.click(within(size).getByRole('radio', { name: '60' }))
    await act(async () => fireEvent.click(within(dialog).getByRole('button', { name: 'Save' })))
    expect(onSave).toHaveBeenLastCalledWith(expect.objectContaining({ place: 'overlay', size: 60 }))
    cleanup()
    // Moved out of the overlay, it keeps no size.
    const sized = dialogFor({ ...lg, place: 'overlay', size: 60 })
    fireEvent.click(within(sized.dialog).getByRole('radio', { name: 'Tab' }))
    await act(async () => fireEvent.click(within(sized.dialog).getByRole('button', { name: 'Save' })))
    expect(sized.onSave.mock.calls.at(-1)![0]).not.toHaveProperty('size')
  })

  it('the left panel is a place, as the others', async () => {
    const lg: MenuEntry = { id: 'lg', label: 'lazygit', launch: { kind: 'command', argv: ['lazygit'] }, scope: 'all', place: 'overlay', size: 60 }
    const { dialog, onSave } = dialogFor(lg)
    const tiles = within(dialog).getByRole('group', { name: 'Opens in' })
    expect(within(tiles).getAllByRole('radio').map((r) => r.parentElement?.textContent)).toEqual(['Tab', 'Split', 'Left panel', 'Bottom panel', 'Right panel', 'Overlay'])
    fireEvent.click(within(tiles).getByRole('radio', { name: 'Left panel' }))
    expect(within(dialog).getByText('A tab in the left panel.')).toBeTruthy()
    await act(async () => fireEvent.click(within(dialog).getByRole('button', { name: 'Save' })))
    expect(onSave).toHaveBeenLastCalledWith(expect.objectContaining({ place: 'left' }))
    expect(onSave.mock.lastCall?.[0]).not.toHaveProperty('size')
  })

  it('the quick terminal stays', () => {
    const { dialog } = dialogFor(settings.newTabMenu[1]!, vi.fn(), () => {})
    expect(within(dialog).queryByRole('button', { name: 'Remove' })).toBeNull()
    for (const p of ['Tab', 'Split', 'Left panel', 'Bottom panel', 'Right panel']) {
      expect((within(dialog).getByRole('radio', { name: p }) as HTMLInputElement).disabled).toBe(true)
    }
    expect((within(dialog).getByRole('radio', { name: 'Overlay' }) as HTMLInputElement).checked).toBe(true)
    // And always a shell.
    for (const k of ['Agent', 'Command']) expect((within(dialog).getByRole('radio', { name: k }) as HTMLInputElement).disabled).toBe(true)
    expect((within(dialog).getByRole('radio', { name: 'Shell' }) as HTMLInputElement).checked).toBe(true)
    expect(within(dialog).getByText('The quick terminal is always an overlay.')).toBeTruthy()
  })

  it('a key the entry has keeps its ⌘: this computer’s main key, never refused for it', () => {
    setWhere({ mac: false })
    const lg: MenuEntry = { id: 'lg', label: 'lazygit', launch: { kind: 'command', argv: ['lazygit'] }, scope: 'all', place: 'overlay', shortcut: sc('Meta+KeyL') }
    const { dialog } = dialogFor(lg)
    expect(within(dialog).getByRole('button', { name: /^Shortcut/ }).textContent).toBe('Ctrl+L')
    expect(within(dialog).getByText('Programs will no longer get Ctrl+L')).toBeTruthy()
    expect((within(dialog).getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(false)
    // A Super press here is refused.
    fireEvent.keyDown(within(dialog).getByRole('button', { name: /^Shortcut/ }), { code: 'KeyK', key: 'k', metaKey: true })
    expect(within(dialog).getByText('Super is not an app key here')).toBeTruthy()
    expect((within(dialog).getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true)
  })
})
