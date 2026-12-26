import type { Settings } from '@agentloft/sdk/protocol.gen.ts'
import type { Layout } from '@agentloft/sdk/protocol.gen.ts'
import type { Bridge } from '@agentloft/sdk/bridge.ts'
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { renderInApp, tab } from '../../test/app.tsx'
import { General, running } from './General.tsx'

afterEach(cleanup)

const settings: Settings = {
  theme: 'hearth',
  scheme: 'system',
  termFont: 'Menlo',
  termSize: 13,
  cursorBlink: false,
  newTabMenu: [],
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

function app(login: 'on' | 'off' | 'foreign', answer: 'on' | 'off' | 'foreign' | 'denied' = 'on'): Bridge {
  return {
    platform: 'linux',
    loginItem: vi.fn(() => Promise.resolve(login)),
    setLoginItem: vi.fn(() => Promise.resolve(answer)),
  } as unknown as Bridge
}

describe('Stop agentloft and all sessions', () => {
  it('the list holds what is hidden', async () => {
    const projects = [
      { id: 'p1', name: 'harbor', color: 'blue' as const, open: true, folder: '/tmp/harbor' },
      { id: 'p2', name: 'sensor', color: 'green' as const, open: false, folder: '/tmp/sensor' },
    ]
    const tabs = [
      tab(1, 'editor'),
      tab(2, 'quick'),
      tab(3, 'logs'),
      tab(4, 'old', { state: { kind: 'exited', code: 0, closed: false } }),
      tab(5, 'ingest', { project: 'p2' }),
    ]
    const layout: Layout = {
      main: [{ kind: 'pane', terminal: 1 }, { kind: 'pane', terminal: 4 }],
      left: [],
      right: [],
      bottom: [{ terminal: 3 }],
      overlays: [{ terminal: 2, opener: { kind: 'shell' } }],
      slots: [],
    }
    const groups = running(projects, { p1: tabs.slice(0, 4), p2: [tabs[4]!] }, { p1: { layout } })
    expect(groups.map((g) => [g.project.name, g.tabs.map((t) => [t.tab.title, t.where])])).toEqual([
      ['harbor', [['editor', null], ['quick', 'overlay'], ['logs', 'bottom panel']]],
      ['sensor', [['ingest', null]]],
    ])

    // On screen: every running one of every project, and Cancel stops nothing.
    const { calls } = renderInApp(<General app={null} />, { settings, projects, tabs })
    expect(screen.getByText(/4 programs are running right now/)).toBeTruthy()
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Stop everything…' })))
    const dialog = screen.getByRole('dialog', { name: 'Stop agentloft and all sessions?' })
    for (const title of ['editor', 'quick', 'logs', 'ingest']) expect(within(dialog).getByText(title)).toBeTruthy()
    expect(within(dialog).queryByText('old')).toBeNull()
    expect(document.activeElement?.textContent).toBe('Keep running')
    await act(async () => fireEvent.click(within(dialog).getByRole('button', { name: 'Keep running' })))
    expect(calls.some((c) => c.method === 'daemon.stop')).toBe(false)
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Stop everything…' })))
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Stop everything' })))
    expect(calls).toContainEqual({ method: 'daemon.stop', params: {} })
  })
})

describe('the app’s own rows', () => {
  it('a browser has no app rows', () => {
    renderInApp(<General app={null} />, { settings })
    expect(screen.queryByLabelText('When the app quits')).toBeNull()
    expect(screen.queryByLabelText('Start when I log in')).toBeNull()
    expect(screen.getByRole('button', { name: 'Stop everything…' })).toBeTruthy()
  })

  it('in the app: when it quits, and the login item', async () => {
    const bridge = app('off', 'on')
    const { calls } = renderInApp(<General app={bridge} />, { settings })
    await act(async () => fireEvent.change(screen.getByLabelText('When the app quits'), { target: { value: 'stop' } }))
    expect(calls).toContainEqual({ method: 'settings.set', params: { key: 'whenAppQuits', value: 'stop' } })
    const login = (await screen.findByLabelText('Start when I log in')) as HTMLInputElement
    expect(login.checked).toBe(false)
    await act(async () => fireEvent.click(login))
    expect(bridge.setLoginItem).toHaveBeenCalledWith(true)
    expect(login.checked).toBe(true)
    expect(screen.getByText(/Turning this off takes effect at the next login; it stops nothing now/)).toBeTruthy()
  })

  it('a foreign login item is left alone', async () => {
    const bridge = app('foreign')
    renderInApp(<General app={bridge} />, { settings })
    const login = (await screen.findByLabelText('Start when I log in')) as HTMLInputElement
    expect(login.disabled).toBe(true)
    expect(screen.getByText(/not made by this app, starts agentloft already/)).toBeTruthy()
    await act(async () => fireEvent.click(login))
    expect(bridge.setLoginItem).not.toHaveBeenCalled()
  })
})

const menu = () => screen.getByRole('combobox', { name: 'When a program exits' }) as HTMLSelectElement

describe('When a program exits', () => {
  it('offers three choices, "if it succeeded" by default, and sends the one picked', async () => {
    const { calls } = renderInApp(<General app={null} />, { settings })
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
    renderInApp(<General app={null} />, { settings: { ...settings, closeOnExit: 'always' } })
    expect(menu().value).toBe('always')
  })
})

const ask = () => screen.getByRole('combobox', { name: 'Ask before closing a tab' }) as HTMLSelectElement

describe('Ask before closing a tab', () => {
  it('offers three choices, "when it’s running something" by default, and sends the one picked', async () => {
    const { calls } = renderInApp(<General app={null} />, { settings })
    expect([...ask().options].map((o) => [o.value, o.textContent])).toEqual([
      ['never', 'Never'],
      ['whenRunning', 'When it’s running something'],
      ['always', 'Always'],
    ])
    expect(ask().value).toBe('whenRunning')
    expect(screen.getByText('An agent at work or asking you something, a command still running, or a shell with something running in it, asks first; an idle shell or an agent idle at its prompt closes at once.')).toBeTruthy()
    await act(async () => fireEvent.change(ask(), { target: { value: 'always' } }))
    expect(calls).toContainEqual({ method: 'settings.set', params: { key: 'askBeforeClose', value: 'always' } })
  })

  it('shows the saved choice', () => {
    renderInApp(<General app={null} />, { settings: { ...settings, askBeforeClose: 'never' } })
    expect(ask().value).toBe('never')
  })
})
