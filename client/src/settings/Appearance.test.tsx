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
  newTabMenu: [{ id: 'e1', label: 'Shell', launch: { kind: 'shell' }, scope: 'all' }],
  newTabDefault: 'e1',
  switchToOpened: true,
}

describe('Close a tab when its program exits', () => {
  it('is on when the daemon does not say, and sends the change', async () => {
    const { calls } = renderInApp(<Appearance />, { settings })
    const toggle = screen.getByRole('switch', { name: 'Close a tab when its program exits' }) as HTMLInputElement
    expect(toggle.checked).toBe(true)
    await act(async () => fireEvent.click(toggle))
    expect(calls).toContainEqual({ method: 'settings.set', params: { key: 'closeOnExit', value: false } })
  })

  it('shows off when it is off', () => {
    renderInApp(<Appearance />, { settings: { ...settings, closeOnExit: false } as Settings })
    expect((screen.getByRole('switch', { name: 'Close a tab when its program exits' }) as HTMLInputElement).checked).toBe(false)
  })
})
