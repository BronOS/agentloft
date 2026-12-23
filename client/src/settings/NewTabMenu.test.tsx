import type { MenuEntry, Settings } from '@agentloft/sdk/protocol.gen.ts'
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { setWhere, where } from '../keys.ts'
import { renderInApp } from '../../test/app.tsx'
import { NewTabMenu } from './NewTabMenu.tsx'

const start = where()
beforeEach(() => setWhere(start))
afterEach(cleanup)
beforeAll(() => {
  // happy-dom has no modal dialogs.
  HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
    this.setAttribute('open', '')
  }
})

const settings: Settings = {
  theme: 'hearth',
  scheme: 'system',
  termFont: 'Menlo',
  termSize: 13,
  cursorBlink: false,
  newTabMenu: [
    { id: 'e1', label: 'Shell', launch: { kind: 'shell' }, scope: 'all', place: 'tab' },
    { id: 'e2', label: 'claude', launch: { kind: 'command', argv: ['claude'] }, scope: 'all', place: 'tab' },
  ],
  newTabDefault: 'e1',
  switchToOpened: true,
  closeOnExit: 'success',
  askBeforeClose: 'whenRunning',
  closeButton: 'left',
  overlaySize: 90, browserPlace: 'panel', browserHome: '', roomMemberPlace: 'group', roomPauseAfter: 100,
  keyPreset: { mac: 'cmd', other: 'ctrl' },
  whenAppQuits: 'keep',
  pluginIndex: 'https://github.com/BronOS/agentloft-plugins',
  pluginKeys: [],
  newTabDismissed: [],
}

/** Opens the Edit dialog of the entry at `at` in the list. */
const edit = (at: number) => {
  const row = within(screen.getByRole('list', { name: 'Entries' })).getAllByRole('listitem')[at]!
  fireEvent.click(within(row).getByRole('button', { name: 'Edit' }))
}

describe('the New tab menu entries', () => {
  it('an agent entry shows its agent’s mark and its model by name, not their ids', async () => {
    const agents = [
      { id: 'claude', label: 'Claude', efforts: [], models: [{ id: 'opus', label: 'Opus 5.5', efforts: [] }] },
      { id: 'codex', label: 'Codex', efforts: [], models: [] },
    ]
    const withAgents: Settings = {
      ...settings,
      newTabMenu: [
        ...settings.newTabMenu,
        { id: 'a1', label: 'Claude Code', launch: { kind: 'agent', agent: 'claude', model: 'opus' }, scope: 'all', place: 'tab' },
        { id: 'a2', label: 'Second opinion', launch: { kind: 'agent', agent: 'codex' }, scope: 'all', place: 'tab' },
        { id: 'a3', label: 'Codex', launch: { kind: 'agent', agent: 'codex' }, scope: 'all', place: 'tab' },
      ],
    }
    await act(async () => {
      renderInApp(<NewTabMenu />, { live: true, settings: withAgents, answer: (m: string) => (m === 'agents.list' ? { agents } : undefined) })
    })
    const rows = within(screen.getByRole('list', { name: 'Entries' })).getAllByRole('listitem')
    expect(rows[2]!.querySelector('.al-am')?.textContent).toBe('C')
    expect(within(rows[2]!).getByText('Opus 5.5')).toBeTruthy()
    // No model chosen: the agent's name, never its id.
    expect(rows[3]!.querySelector('.al-am')?.textContent).toBe('C')
    expect(rows[3]!.querySelector('.lbl small.m')?.textContent).toBe('Codex')
    // Named as its agent: no hint that would only repeat the name.
    expect(rows[4]!.querySelector('.lbl small.m')).toBeNull()
    expect(within(rows[2]!).queryByText('claude')).toBeNull()
  })

  it('Add entry adds a command by default, in a tab', async () => {
    const { calls } = renderInApp(<NewTabMenu />, { settings })
    fireEvent.click(screen.getByRole('button', { name: /Add entry/ }))
    const dialog = screen.getByRole('dialog', { name: 'Add to the New tab menu' })
    expect((within(dialog).getByRole('radio', { name: 'Command' }) as HTMLInputElement).checked).toBe(true)
    expect((within(dialog).getByRole('radio', { name: 'Tab' }) as HTMLInputElement).checked).toBe(true)
    fireEvent.change(within(dialog).getByLabelText('Name in the menu'), { target: { value: 'tests' } })
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Command' }), { target: { value: 'pnpm test' } })
    await act(async () => fireEvent.click(within(dialog).getByRole('button', { name: 'Add' })))
    const sent = calls.find((c) => c.method === 'settings.set')!.params as { key: string; value: Settings['newTabMenu'] }
    expect(sent.key).toBe('newTabMenu')
    expect(sent.value.at(-1)).toMatchObject({ label: 'tests', launch: { kind: 'command', argv: ['pnpm', 'test'] }, scope: 'all', place: 'tab' })
  })

  it('the Shell entry has no command and no Remove; it stays a shell', async () => {
    const { calls } = renderInApp(<NewTabMenu />, { settings })
    edit(0)
    const dialog = screen.getByRole('dialog')
    expect(within(dialog).queryByRole('textbox', { name: 'Command' })).toBeNull()
    expect(within(dialog).queryByRole('button', { name: 'Remove' })).toBeNull()
    fireEvent.change(within(dialog).getByLabelText('Name in the menu'), { target: { value: 'zsh' } })
    await act(async () => fireEvent.click(within(dialog).getByRole('button', { name: 'Save' })))
    const sent = calls.find((c) => c.method === 'settings.set')!.params as { value: Settings['newTabMenu'] }
    expect(sent.value[0]).toEqual({ id: 'e1', label: 'zsh', launch: { kind: 'shell' }, scope: 'all', place: 'tab' })
  })

  it('removing an agent’s last entry saves it as removed, beside the ones removed before', async () => {
    const withQa: Settings = { ...settings, newTabMenu: [...settings.newTabMenu, { id: 'q', label: 'QA', launch: { kind: 'agent', agent: 'qa' }, scope: 'all', place: 'tab' }], newTabDismissed: ['kite'] }
    const { calls } = renderInApp(<NewTabMenu />, { settings: withQa })
    edit(2)
    await act(async () => fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Remove' })))
    const sets = calls.filter((c) => c.method === 'settings.set').map((c) => c.params as { key: string; value: unknown })
    expect(sets.find((c) => c.key === 'newTabDismissed')?.value).toEqual(['kite', 'qa'])
    expect((sets.find((c) => c.key === 'newTabMenu')!.value as MenuEntry[]).map((e) => e.id)).toEqual(['e1', 'e2'])
  })

  it('a command entry keeps its command field and can be removed', () => {
    renderInApp(<NewTabMenu />, { settings })
    edit(1)
    const dialog = screen.getByRole('dialog')
    expect((within(dialog).getByRole('textbox', { name: 'Command' }) as HTMLInputElement).value).toBe('claude')
    expect(within(dialog).getByRole('button', { name: 'Remove' })).toBeTruthy()
  })
})

/** The list's row of the entry named `label`. */
const row = (label: string) =>
  within(screen.getByRole('list', { name: 'Entries' }))
    .getAllByRole('listitem')
    .find((li) => li.textContent?.includes(label))!

describe('the list', () => {
  const keyed: Settings = {
    ...settings,
    newTabMenu: [
      ...settings.newTabMenu,
      { id: 'lg', label: 'lazygit', launch: { kind: 'command', argv: ['lazygit'] }, scope: 'all', place: 'overlay', shortcut: { code: 'KeyL', ctrl: false, alt: false, shift: false, meta: true } },
      { id: 'logs', label: 'Logs', launch: { kind: 'command', argv: ['tail'] }, scope: 'all', place: 'bottom', shortcut: { code: 'KeyD', ctrl: false, alt: false, shift: false, meta: true } },
    ],
  }

  it('a shortcut is told in this device’s words', () => {
    // A Mac with ⌘ keys: ⌘L, ⌘D as stored, nothing taken.
    setWhere({ mac: true })
    renderInApp(<NewTabMenu />, { settings: keyed })
    expect(within(row('lazygit')).getByText('⌘L')).toBeTruthy()
    expect(within(row('lazygit')).getByText('Overlay')).toBeTruthy()
    expect(within(row('Logs')).getByText('Bottom panel')).toBeTruthy()
    expect(row('lazygit').querySelector('.why')).toBeNull()
    cleanup()
    // Linux with the Ctrl keys: ⌘L is Ctrl+L, which takes a key from programs; ⌘D would be Ctrl+D, so it is no key.
    setWhere({ mac: false })
    renderInApp(<NewTabMenu />, { settings: keyed })
    expect(within(row('lazygit')).getByText('Ctrl+L')).toBeTruthy()
    expect(row('lazygit').querySelector('.why')?.textContent).toBe('Programs in the terminal no longer get Ctrl+L (in a shell it clears the screen).')
    expect(row('Logs').querySelector('.keys.lost')).toBeTruthy()
    expect(row('Logs').querySelector('.why')?.textContent).toBe('Ctrl+D always goes to the program, so this entry has no key here.')
    // The same columns as a row without a key: name, place, key or scope, actions.
    expect(row('lazygit').children).toHaveLength(row('Shell').children.length)
    // The dialog says the same in the same words.
    fireEvent.click(within(row('lazygit')).getByRole('button', { name: 'Edit' }))
    const dialog = screen.getByRole('dialog')
    expect(within(dialog).getByRole('button', { name: /^Shortcut/ }).textContent).toBe('Ctrl+L')
    expect(within(dialog).getByText(/Programs will no longer get Ctrl\+L|Programs no longer get Ctrl\+L/)).toBeTruthy()
  })
})
