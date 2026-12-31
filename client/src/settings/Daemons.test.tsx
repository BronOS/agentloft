// The app's daemons as Settings lists them: one line each, and what its button does.

import type { AppWindow, DaemonRow } from '@agentloft/sdk/bridge.ts'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { daemonLine, Daemons } from './Daemons.tsx'

afterEach(cleanup)

const row = (d: Partial<DaemonRow>): DaemonRow => ({ id: 'https://example.com', name: 'studio', url: 'https://example.com', state: 'answering', needs: 0, projects: 1, current: false, version: null, ...d })

it('says how each daemon is', () => {
  expect(daemonLine(row({}))).toBe('https://example.com · connected · 1 project')
  expect(daemonLine(row({ state: 'away', version: 'older' }))).toBe('https://example.com · not answering · older than this app')
  expect(daemonLine(row({ version: 'older', update: { was: '0.12.1', comes: '0.13.0' } }))).toBe('https://example.com · connected · 1 project · version 0.12.1, older than this app')
  expect(daemonLine(row({ state: 'notAllowed' }))).toBe('https://example.com · does not allow this app any more')
  expect(daemonLine(row({ id: 'here', projects: 2 }))).toBe('running · 2 projects')
  expect(daemonLine(row({ id: 'here', state: 'none' }))).toBe('No daemon installed')
})

it('opens, installs, connects and removes through the app, and follows its list', async () => {
  const told: ((r: DaemonRow[]) => void)[] = []
  const app = {
    daemons: async () => [row({ id: 'here', name: 'This computer', state: 'none' }), row({})],
    onDaemons: (cb: (r: DaemonRow[]) => void) => (told.push(cb), () => {}),
    openDaemon: vi.fn(async () => {}),
    forgetDaemon: vi.fn(async () => {}),
    updateDaemon: vi.fn(async () => {}),
    appPage: vi.fn(async () => {}),
  }
  render(<Daemons app={app as unknown as AppWindow} />)
  fireEvent.click(await screen.findByRole('button', { name: 'Open studio' }))
  expect(app.openDaemon).toHaveBeenCalledWith('https://example.com')
  fireEvent.click(screen.getByRole('button', { name: 'Remove studio' }))
  expect(app.forgetDaemon).toHaveBeenCalledWith('https://example.com')
  expect(screen.queryByRole('button', { name: 'Remove This computer' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Install…' }))
  expect(app.appPage).toHaveBeenLastCalledWith('install')

  expect(screen.queryByRole('button', { name: /^Update/ }), 'one that is only older').toBeNull()
  act(() => told[0]!([row({ version: 'older', update: { was: '0.12.1', comes: '0.13.0' } }), row({ id: 'https://c.example', name: 'shed', version: 'older' })]))
  expect(screen.getAllByRole('button', { name: /^Update/ })).toHaveLength(1)
  fireEvent.click(screen.getByRole('button', { name: 'Update studio' }))
  expect(app.updateDaemon).toHaveBeenCalledWith('https://example.com')

  act(() => told[0]!([row({ state: 'notAllowed' }), row({ id: 'https://b.example', name: 'attic', current: true })]))
  const items = screen.getAllByRole('listitem')
  fireEvent.click(within(items[0]!).getByRole('button', { name: 'Connect…' }))
  expect(app.appPage).toHaveBeenLastCalledWith('connect')
  expect(within(items[1]!).getByText('This window')).toBeTruthy()
  expect(within(items[1]!).queryByRole('button', { name: /^Open/ })).toBeNull()
})
