import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { renderInApp } from '../../../test/app.tsx'
import { currentRoute, navigate } from '../../router.ts'
import { Settings } from '../Settings.tsx'
import { plugin } from './fixtures.ts'

const settle = () => act(async () => {})
/** A plugin's settings view's place, on its page. */
const drawn = () => document.querySelector('.al-set-card.sv .vplace')
/** The daemon's answers a plugin's page reads on its own. */
const answer = (m: string) =>
  m === 'plugin.settings.get' ? { fields: [] } : m === 'plugin.log' ? { lines: [] } : m === 'plugin.status' ? { hosts: [] } : undefined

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
    const { unmount } = renderInApp(<Settings section="plugin" sub="reviewer" />, { plugins: [plugin()], answer, live: true })
    await settle()
    expect(screen.getByRole('heading', { level: 1, name: 'Reviewer' })).toBeTruthy()
    expect(screen.getByRole('link', { name: /Reviewer/ }).getAttribute('aria-current')).toBe('page')
    expect(screen.getByRole('link', { name: /^Plugins/ }).getAttribute('aria-current')).toBeNull()
    unmount()
    const { calls } = renderInApp(<Settings section="plugin" sub="dev.x.other" />, { plugins: [plugin()], live: true, answer: (m) => (m === 'plugin.index.list' ? { entries: [], hidden: [], source: 'index' } : undefined) })
    await settle()
    expect(calls.map((c) => c.method)).toContain('plugin.index.list')
  })

  it('Discover on a fresh load: the index is read once the window connects, never refused as not connected', async () => {
    const index = { entries: [], hidden: [], source: 'index' }
    const { calls, setClient } = renderInApp(<Settings section="plugins" sub="discover" />, { plugins: [], answer: (m) => (m === 'plugin.index.list' ? index : undefined) })
    await settle()
    expect(calls.filter((c) => c.method === 'plugin.index.list')).toHaveLength(0)
    expect(screen.queryByText(/not connected/)).toBeNull()
    act(() => setClient('new'))
    await settle()
    expect(calls.filter((c) => c.method === 'plugin.index.list').length).toBeGreaterThan(0)
    expect(screen.queryByText(/not connected/)).toBeNull()
  })

  it('Installed calls the daemon through the session', async () => {
    const { calls } = renderInApp(<Settings section="plugins" />, { plugins: [plugin({ on: [] })], live: true })
    fireEvent.click(screen.getByRole('switch', { name: 'Reviewer on in harbor' }))
    await settle()
    expect(calls).toContainEqual({ method: 'plugin.enable', params: { plugin: 'reviewer', project: 'p1', on: true } })
  })

  describe('its settings view', () => {
    const rules = { placement: 9, plugin: 'reviewer', pluginName: 'Reviewer', view: 'rules', place: 'settings', title: 'Rules', backend: 'up', dirty: false, hosts: ['settings'] } as const
    const attach = { instance: 1, url: '/v/tk/reviewer@1.0.0/views/rules/index.html', nonce: 'n', from: { kind: 'person' } }

    it('a project plugin’s is the picked project’s, asked for with plugin.list', async () => {
      const { calls } = renderInApp(<Settings section="plugin" sub="reviewer" />, {
        live: true,
        plugins: [plugin({ scope: 'project' })],
        views: [{ ...rules, hosts: [...rules.hosts] }],
        answer: (m, params) =>
          m === 'plugin.list'
            ? { plugins: [plugin({ scope: 'project', ...((params as { project?: string }).project === 'p1' ? { settingsView: 9 } : {}) })], secrets: { backend: 'file', state: 'ready' } }
            : m === 'view.attach'
              ? attach
              : answer(m),
      })
      await settle()
      expect(calls).toContainEqual({ method: 'plugin.list', params: { project: 'p1' } })
      expect(screen.getByRole('region', { name: 'Rules' })).toBeTruthy()
      expect(drawn()).not.toBeNull()
    })

    it('on a fresh load, it is asked for once the window connects', async () => {
      const { calls, setClient } = renderInApp(<Settings section="plugin" sub="reviewer" />, {
        plugins: [plugin({ scope: 'project' })],
        views: [{ ...rules, hosts: [...rules.hosts] }],
        answer: (m) =>
          m === 'plugin.list'
            ? { plugins: [plugin({ scope: 'project', settingsView: 9 })], secrets: { backend: 'file', state: 'ready' } }
            : m === 'view.attach'
              ? attach
              : answer(m),
      })
      await settle()
      expect(calls.map((c) => c.method)).not.toContain('plugin.list')
      act(() => setClient('new'))
      await settle()
      expect(calls).toContainEqual({ method: 'plugin.list', params: { project: 'p1' } })
      expect(screen.getByRole('region', { name: 'Rules' })).toBeTruthy()
    })

    it('an app plugin’s comes with it, and nothing is asked', async () => {
      const { calls } = renderInApp(<Settings section="plugin" sub="reviewer" />, {
        plugins: [plugin({ scope: 'app', settingsView: 9 })],
        views: [{ ...rules, hosts: [...rules.hosts] }],
        answer: (m) => (m === 'view.attach' ? attach : answer(m)),
      })
      await settle()
      expect(calls.map((c) => c.method)).not.toContain('plugin.list')
      expect(drawn()).not.toBeNull()
    })

    it('a project plugin with no project picked has none', async () => {
      const { calls } = renderInApp(<Settings section="plugin" sub="reviewer" />, { plugins: [plugin({ scope: 'project' })], projects: [], answer })
      await settle()
      expect(calls.map((c) => c.method)).not.toContain('plugin.list')
      expect(drawn()).toBeNull()
    })
  })
})
