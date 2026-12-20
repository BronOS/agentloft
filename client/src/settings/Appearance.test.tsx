import type { Settings } from '@agentloft/sdk/protocol.gen.ts'
import { act, cleanup, fireEvent, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { renderInApp } from '../../test/app.tsx'
import { Appearance } from './pages.tsx'

afterEach(cleanup)

const settings: Settings = {
  theme: 'hearth',
  scheme: 'system',
  termFont: 'Menlo',
  termSize: 13,
  cursorBlink: false,
  newTabMenu: [{ id: 'e1', label: 'Shell', launch: { kind: 'shell' }, scope: 'all', place: 'tab' }],
  newTabDefault: 'e1',
  switchToOpened: true,
  closeOnExit: 'success',
  overlaySize: 90,
  keyPreset: { mac: 'cmd', other: 'ctrl' },
  whenAppQuits: 'keep',
  pluginIndex: 'https://github.com/BronOS/agentloft-plugins',
  pluginKeys: [],
  newTabDismissed: [],
}

const menu = () => screen.getByRole('combobox', { name: 'When a program exits' }) as HTMLSelectElement

describe('When a program exits', () => {
  it('offers three choices, "if it succeeded" by default, and sends the one picked', async () => {
    const { calls } = renderInApp(<Appearance />, { settings })
    expect([...menu().options].map((o) => [o.value, o.textContent])).toEqual([
      ['always', 'Close the tab'],
      ['success', 'Close it if it succeeded'],
      ['never', 'Keep the tab'],
    ])
    expect(menu().value).toBe('success')
    expect(screen.getByText('A shell closes on Ctrl+D or exit; a command that failed stays to show its error.')).toBeTruthy()
    await act(async () => fireEvent.change(menu(), { target: { value: 'never' } }))
    expect(calls).toContainEqual({ method: 'settings.set', params: { key: 'closeOnExit', value: 'never' } })
  })

  it('shows the saved choice', () => {
    renderInApp(<Appearance />, { settings: { ...settings, closeOnExit: 'always' } })
    expect(menu().value).toBe('always')
  })
})

describe('Overlays', () => {
  it('five overlay sizes', async () => {
    const { calls } = renderInApp(<Appearance />, { settings })
    const group = screen.getByRole('group', { name: 'Overlay size' })
    const radios = [...group.querySelectorAll('input[type=radio]')] as HTMLInputElement[]
    expect(radios.map((r) => r.parentElement?.textContent)).toEqual(['100%', '90%', '80%', '70%', '60%'])
    expect(radios.find((r) => r.checked)?.parentElement?.textContent).toBe('90%')
    await act(async () => fireEvent.click(radios[4]!))
    expect(calls).toContainEqual({ method: 'settings.set', params: { key: 'overlaySize', value: 60 } })
  })
})
