import type { Settings } from '@agentloft/sdk/protocol.gen.ts'
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { renderInApp } from '../../test/app.tsx'
import { NewTabMenu } from './NewTabMenu.tsx'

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
  overlaySize: 90,
  keyPreset: { mac: 'cmd', other: 'ctrl' },
  whenAppQuits: 'keep',
}

/** Opens the Edit dialog of the entry at `at` in the list. */
const edit = (at: number) => {
  const row = within(screen.getByRole('list', { name: 'Entries' })).getAllByRole('listitem')[at]!
  fireEvent.click(within(row).getByRole('button', { name: 'Edit' }))
}

describe('the New tab menu entries', () => {
  it('Add entry adds a command: there is no Shell choice', async () => {
    const { calls } = renderInApp(<NewTabMenu />, { settings })
    fireEvent.click(screen.getByRole('button', { name: /Add entry/ }))
    const dialog = screen.getByRole('dialog')
    expect(within(dialog).queryByText('Kind')).toBeNull()
    expect(within(dialog).queryByRole('radio', { name: 'Shell' })).toBeNull()
    fireEvent.change(within(dialog).getByLabelText('Name in the menu'), { target: { value: 'tests' } })
    fireEvent.change(within(dialog).getByLabelText('Command'), { target: { value: 'pnpm test' } })
    await act(async () => fireEvent.click(within(dialog).getByRole('button', { name: 'Add' })))
    const sent = calls.find((c) => c.method === 'settings.set')!.params as { key: string; value: Settings['newTabMenu'] }
    expect(sent.key).toBe('newTabMenu')
    expect(sent.value.at(-1)).toMatchObject({ label: 'tests', launch: { kind: 'command', argv: ['pnpm', 'test'] }, scope: 'all' })
  })

  it('the Shell entry is renamed only: no command, no project, no Remove; it stays a shell', async () => {
    const { calls } = renderInApp(<NewTabMenu />, { settings })
    edit(0)
    const dialog = screen.getByRole('dialog')
    expect(within(dialog).queryByLabelText('Command')).toBeNull()
    expect(within(dialog).queryByLabelText('In')).toBeNull()
    expect(within(dialog).queryByRole('button', { name: 'Remove' })).toBeNull()
    fireEvent.change(within(dialog).getByLabelText('Name in the menu'), { target: { value: 'zsh' } })
    await act(async () => fireEvent.click(within(dialog).getByRole('button', { name: 'Save' })))
    const sent = calls.find((c) => c.method === 'settings.set')!.params as { value: Settings['newTabMenu'] }
    expect(sent.value[0]).toEqual({ id: 'e1', label: 'zsh', launch: { kind: 'shell' }, scope: 'all', place: 'tab' })
  })

  it('a command entry keeps its command field and can be removed', () => {
    renderInApp(<NewTabMenu />, { settings })
    edit(1)
    const dialog = screen.getByRole('dialog')
    expect((within(dialog).getByLabelText('Command') as HTMLInputElement).value).toBe('claude')
    expect(within(dialog).getByRole('button', { name: 'Remove' })).toBeTruthy()
  })
})
