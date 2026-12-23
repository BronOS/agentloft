import type { Settings } from '@agentloft/sdk/protocol.gen.ts'
import { act, cleanup, fireEvent, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { renderInApp } from '../../test/app.tsx'
import { Appearance } from './pages.tsx'
import { PAGES } from './Settings.tsx'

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
  askBeforeClose: 'whenRunning',
  closeButton: 'left',
  overlaySize: 90, browserPlace: 'panel', browserHome: '', roomMemberPlace: 'group', roomPauseAfter: 100,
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

const ask = () => screen.getByRole('combobox', { name: 'Ask before closing a tab' }) as HTMLSelectElement

describe('Ask before closing a tab', () => {
  it('offers three choices, "when it’s running something" by default, and sends the one picked', async () => {
    const { calls } = renderInApp(<Appearance />, { settings })
    expect([...ask().options].map((o) => [o.value, o.textContent])).toEqual([
      ['never', 'Never'],
      ['whenRunning', 'When it’s running something'],
      ['always', 'Always'],
    ])
    expect(ask().value).toBe('whenRunning')
    expect(screen.getByText('An agent at work or asking you something, or a command still running, asks first; an idle shell or an agent idle at its prompt closes at once.')).toBeTruthy()
    await act(async () => fireEvent.change(ask(), { target: { value: 'always' } }))
    expect(calls).toContainEqual({ method: 'settings.set', params: { key: 'askBeforeClose', value: 'always' } })
  })

  it('shows the saved choice', () => {
    renderInApp(<Appearance />, { settings: { ...settings, askBeforeClose: 'never' } })
    expect(ask().value).toBe('never')
  })
})

const side = () => screen.getByRole('combobox', { name: 'Close button' }) as HTMLSelectElement

describe('Close button', () => {
  it('Left or Right, Left by default, and sends the one picked', async () => {
    const { calls } = renderInApp(<Appearance />, { settings })
    expect([...side().options].map((o) => [o.value, o.textContent])).toEqual([
      ['left', 'Left'],
      ['right', 'Right'],
    ])
    expect(side().value).toBe('left')
    await act(async () => fireEvent.change(side(), { target: { value: 'right' } }))
    expect(calls).toContainEqual({ method: 'settings.set', params: { key: 'closeButton', value: 'right' } })
  })

  it('shows the saved choice, and sends Left back', async () => {
    const { calls } = renderInApp(<Appearance />, { settings: { ...settings, closeButton: 'right' } })
    expect(side().value).toBe('right')
    await act(async () => fireEvent.change(side(), { target: { value: 'left' } }))
    expect(calls).toContainEqual({ method: 'settings.set', params: { key: 'closeButton', value: 'left' } })
  })

  it('sits right after "Ask before closing a tab"', () => {
    renderInApp(<Appearance />, { settings })
    const all = screen.getAllByRole('combobox')
    expect(all.indexOf(side())).toBe(all.indexOf(ask()) + 1)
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

describe('the search', () => {
  it('finds every row of Appearance by its label ("Size" twice: the overlay\'s is "Overlay size")', () => {
    renderInApp(<Appearance />, { settings })
    const finds = PAGES.find((p) => p.id === 'appearance')!.finds
    const labels = [...document.querySelectorAll('label[for]')].map((l) => l.textContent?.trim() ?? '').filter((l) => l && l !== 'Size')
    expect(labels).toContain('Close button')
    expect(labels.filter((l) => !finds.includes(l))).toEqual([])
  })
})
