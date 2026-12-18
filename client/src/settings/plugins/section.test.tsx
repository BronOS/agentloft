import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { renderInApp } from '../../../test/app.tsx'
import { currentRoute, navigate } from '../../router.ts'
import { Settings } from '../Settings.tsx'
import { plugin } from './fixtures.ts'

const settle = () => act(async () => {})
/** The daemon's answers a plugin's page reads on its own. */
const answer = (m: string) =>
  m === 'plugin.settings.get' ? { fields: [], values: {}, secretsSet: [] } : m === 'plugin.log' ? { lines: [] } : m === 'plugin.status' ? { hosts: [] } : undefined

afterEach(() => {
  cleanup()
  navigate({ page: 'main' }, { replace: true })
})

describe('Settings › Plugins', () => {
  it('the nav lists each installed plugin under Plugin settings, marked off where it is off', () => {
    renderInApp(<Settings section="plugins" />, {
      plugins: [plugin(), plugin({ id: 'dev.x.notes', name: 'Notes', on: [] }), plugin({ id: 'dev.x.new', name: 'New', update: { version: '2.0.0', widens: false } })],
    })
    const aside = screen.getByLabelText('Settings')
    const list = within(aside)
    expect(list.getByText('Plugin settings')).toBeTruthy()
    const notes = list.getByRole('link', { name: /Notes/ })
    expect(within(notes).getByText('off here')).toBeTruthy()
    expect(within(list.getByRole('link', { name: /Reviewer/ })).queryByText('off here')).toBeNull()
    // The Plugins entry counts the updates.
    expect(within(list.getByRole('link', { name: /^Plugins/ })).getByText('1')).toBeTruthy()
    fireEvent.click(notes)
    expect(currentRoute()).toEqual({ page: 'settings', section: 'plugin', sub: 'dev.x.notes' })
  })

  it('no plugin installed: no Plugin settings list', () => {
    renderInApp(<Settings section="plugins" />, { plugins: [] })
    expect(screen.queryByText('Plugin settings')).toBeNull()
  })

  it('a plugin’s page is drawn under its nav entry; an id not installed is the index’s', async () => {
    const { unmount } = renderInApp(<Settings section="plugin" sub="reviewer" />, { plugins: [plugin()], answer })
    await settle()
    expect(screen.getByRole('heading', { level: 1, name: 'Reviewer' })).toBeTruthy()
    expect(screen.getByRole('link', { name: /Reviewer/ }).getAttribute('aria-current')).toBe('page')
    expect(screen.getByRole('link', { name: /^Plugins/ }).getAttribute('aria-current')).toBeNull()
    unmount()
    const { calls } = renderInApp(<Settings section="plugin" sub="dev.x.other" />, { plugins: [plugin()], answer: (m) => (m === 'plugin.index.list' ? { entries: [], hidden: [], source: 'index' } : undefined) })
    await settle()
    expect(calls.map((c) => c.method)).toContain('plugin.index.list')
  })

  it('Installed calls the daemon through the session', async () => {
    const { calls } = renderInApp(<Settings section="plugins" />, { plugins: [plugin({ on: [] })] })
    fireEvent.click(screen.getByRole('switch', { name: 'Reviewer on in harbor' }))
    await settle()
    expect(calls).toContainEqual({ method: 'plugin.enable', params: { plugin: 'reviewer', project: 'p1', on: true } })
  })
})
