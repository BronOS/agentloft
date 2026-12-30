import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { renderInApp } from '../../../test/app.tsx'
import { acts } from '../../plugins/gesture.ts'
import { currentRoute, navigate } from '../../router.ts'
import { ICONS } from '../../ui/icons.ts'
import { Settings } from '../Settings.tsx'
import { plugin } from './fixtures.ts'
import { panelPlace } from './Section.tsx'

const settle = () => act(async () => {})
/** A plugin's settings view's place, on its page. */
const drawn = () => document.querySelector('.al-set-card.sv .vplace')
/** The agent's mark drawn as a plugin's icon in the nav, or on its card in the list, or null. */
const mark = (el: HTMLElement) => el.querySelector('.pl-am, .card-pic b')?.textContent ?? null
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
      plugins: [plugin(), plugin({ id: 'dev.x.notes', name: 'Notes', on: [] }), plugin({ id: 'dev.x.new', name: 'New', update: { version: '2.0.0' } })],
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

  it('an adapter plugin that declares an icon is drawn with it, not with its agent’s mark', async () => {
    const codex = plugin({ id: 'agentloft.codex', name: 'Codex', icon: 'term', source: { kind: 'bundled' } as never })
    const agent = { id: 'codex', plugin: 'agentloft.codex', label: 'Codex', mark: 'X', state: 'ready', refuses: [], isolated: true, replies: true, models: [], efforts: [] }
    renderInApp(<Settings section="plugins" />, { plugins: [codex], settings: {} as never, live: true, answer: (m) => (m === 'agents.list' ? { agents: [agent] } : answer(m)) })
    await settle()
    const link = within(screen.getByLabelText('Settings')).getByRole('link', { name: /Codex/ })
    expect(mark(link)).toBeNull()
    expect(link.querySelector('.picon path')!.getAttribute('d')).toBe(ICONS.term)
    const row = document.querySelector<HTMLElement>('.pl-row')!
    expect(mark(row)).toBeNull()
    expect(row.querySelector('.card-pic path')!.getAttribute('d')).toBe(ICONS.term)
  })

  it('an adapter plugin without an icon is drawn with its agent’s mark, in the nav and the Plugins list; another keeps its own icon', async () => {
    // Without its agent's mark it would get the generic plugin icon.
    const { icon: _declared, ...codex } = plugin({ id: 'agentloft.codex', name: 'Codex', source: { kind: 'bundled' } as never })
    const reply = plugin({ id: 'agentloft.reply', name: 'Latest reply', icon: 'info', source: { kind: 'bundled' } as never })
    const agent = { id: 'codex', plugin: 'agentloft.codex', label: 'Codex', mark: 'X', state: 'ready', refuses: [], isolated: true, replies: true, models: [], efforts: [] }
    renderInApp(<Settings section="plugins" />, { plugins: [codex, reply], settings: {} as never, live: true, answer: (m) => (m === 'agents.list' ? { agents: [agent] } : answer(m)) })
    await settle()
    const nav = within(screen.getByLabelText('Settings'))
    expect(mark(nav.getByRole('link', { name: /Codex/ }))).toBe('X')
    expect(mark(nav.getByRole('link', { name: /Latest reply/ }))).toBeNull()
    expect(nav.getByRole('link', { name: /Latest reply/ }).querySelector('.picon svg')).toBeTruthy()
    const rows = [...document.querySelectorAll<HTMLElement>('.pl-row')]
    const row = (name: string) => rows.find((r) => r.textContent?.includes(name))!
    expect(mark(row('Codex'))).toBe('X')
    expect(row('Codex').querySelector('svg.al-i path')?.getAttribute('d')).not.toBe(ICONS.puzzle)
    expect(mark(row('Latest reply'))).toBeNull()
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

    it('what it asks of the window: a link after a press opens, without one it asks, and a file is no matter of Settings', async () => {
      const open = vi.spyOn(window, 'open').mockReturnValue(null)
      const { emit } = renderInApp(<Settings section="plugin" sub="reviewer" />, { live: true, plugins: [plugin({ scope: 'app', settingsView: 9 })], views: [{ ...rules, hosts: [...rules.hosts] }], answer: (m) => (m === 'view.attach' ? attach : answer(m)) })
      await settle()
      const url = 'https://accounts.example.com/sign-in'
      const asked = (effect: object, click: boolean) => emit('client.effect', { placement: 9, plugin: 'reviewer', effect, click, handed: false })
      asked({ kind: 'open', url }, true)
      expect(open.mock.calls).toEqual([[url, '_blank', 'noopener,noreferrer']])
      asked({ kind: 'openFile', project: 'p1', path: 'a.md' }, false)
      expect(screen.queryByText(/Reviewer wants to/)).toBeNull()
      asked({ kind: 'open', url }, false)
      expect(open).toHaveBeenCalledTimes(1)
      const yes = await screen.findByRole<HTMLButtonElement>('button', { name: 'Open' })
      // It takes no click in its first second.
      while (yes.disabled) await act(() => new Promise((r) => setTimeout(r, 50)))
      fireEvent.click(yes)
      await settle()
      expect(open).toHaveBeenCalledTimes(2)
      emit('notice.show', { plugin: 'reviewer', text: 'Signed in', level: 'info' })
      expect(screen.getByText('Reviewer: Signed in')).toBeTruthy()
      open.mockRestore()
    })

    it('a click handed on for a view that no settings page can show is used up here', async () => {
      const came = vi.spyOn(acts, 'came').mockImplementation(() => {})
      const { emit } = renderInApp(<Settings section="plugin" sub="reviewer" />, { live: true, plugins: [plugin({ scope: 'app', settingsView: 9 })], views: [{ ...rules, hosts: [...rules.hosts] }], answer: (m) => (m === 'view.attach' ? attach : answer(m)) })
      await settle()
      const front = (handed: boolean) => emit('client.effect', { plugin: 'reviewer', effect: { kind: 'reveal', target: { placement: 3 } }, click: handed, handed })
      front(true)
      expect(came).toHaveBeenCalledTimes(1)
      // One that would ask first asks nothing here.
      front(false)
      expect(came).toHaveBeenCalledTimes(1)
      expect(screen.queryByText(/Reviewer wants to/)).toBeNull()
      came.mockRestore()
    })

    it('a project plugin with no project picked has none', async () => {
      const { calls } = renderInApp(<Settings section="plugin" sub="reviewer" />, { plugins: [plugin({ scope: 'project' })], projects: [], answer })
      await settle()
      expect(calls.map((c) => c.method)).not.toContain('plugin.list')
      expect(drawn()).toBeNull()
    })
  })
})

/** A view in the model, by its placement. */
const v = (placement: number, view: string, place: string, project = 'p1') => [placement, { placement, plugin: 'reviewer', view, place, project }]

it('where a plugin’s panel is in a project: on a strip, a tab, over the window, or closed', () => {
  const model = {
    views: Object.fromEntries([v(1, 'a', 'zone'), v(2, 'b', 'tab'), v(3, 'c', 'overlay'), v(4, 'd', 'zone', 'p2'), v(5, 'e', 'settings')]),
    layouts: { p1: { layout: { main: [{ kind: 'view', placement: 2 }], left: [{ terminal: 9 }], right: [], bottom: [{ placement: 1 }], overlays: [{ placement: 3 }] } } },
  } as never
  expect(['a', 'b', 'c', 'd', 'e'].map((view) => panelPlace(model, 'reviewer', view, 'p1'))).toEqual(['bottom', 'tab', 'window', null, null])
  expect(panelPlace(model, 'dev.x.other', 'a', 'p1')).toBeNull()
})

const page = (secrets: unknown) => renderInApp(<Settings section="plugins" />, { plugins: [plugin()], live: true, answer: (m) => (m === 'plugin.list' ? { plugins: [], secrets } : answer(m)) })

describe('Settings › Plugins, the secrets', () => {
  it('says nothing while they are open', async () => {
    page({ backend: 'keychain', state: 'ready' })
    await settle()
    expect(screen.queryByText(/^Secrets/)).toBeNull()
  })

  it('says why they are locked, tries again on a click, and goes once they are open', async () => {
    const r = page({ backend: 'keychain', state: 'locked', why: 'refused' })
    await settle()
    expect(screen.getByText('Secrets are locked')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(r.calls.filter((c) => c.method === 'secrets.unlock')).toHaveLength(1)
    r.emit('secrets.changed', { backend: 'keychain', state: 'locked', why: 'asking' })
    expect(screen.getByText('Secrets wait for you')).toBeTruthy()
    // The question is on the screen already: nothing to press here.
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
    r.emit('secrets.changed', { backend: 'keychain', state: 'ready' })
    expect(screen.queryByText(/^Secrets/)).toBeNull()
  })
})
