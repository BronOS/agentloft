import type { AgentInfo, PluginInfo, TabAgent } from '@agentloft/sdk/protocol.gen.ts'
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import type { Bridge } from '@agentloft/sdk/bridge.ts'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { renderInApp, tab } from '../../test/app.tsx'
import { AgentsSection, AgentsTail, offWords } from './AgentsSection.tsx'
import { currentRoute } from '../router.ts'

// The desktop app's bridge, when a test sets one: null is a browser. The toasts shown, as words.
const app = vi.hoisted(() => ({ bridge: null as Partial<Bridge> | null, toasts: [] as { text: string; error: boolean }[] }))
vi.mock('@agentloft/sdk/bridge.ts', () => ({
  get appWindow() {
    return app.bridge
  },
  remoteWindow: null,
  get bridge() {
    return app.bridge
  },
}))
vi.mock('../ui/toast.tsx', async (actual) => ({
  ...(await actual<typeof import('../ui/toast.tsx')>()),
  toast: (text: string, o: { error?: boolean } = {}) => void app.toasts.push({ text, error: !!o.error }),
}))
beforeEach(() => void ((app.bridge = null), (app.toasts.length = 0)))

afterEach(cleanup)
beforeAll(() => {
  HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
    this.setAttribute('open', '')
  }
})

const info = (over: Partial<AgentInfo> = {}): AgentInfo => ({
  id: 'codex',
  plugin: 'agentloft.codex',
  label: 'Codex',
  mark: 'X',
  state: 'ready',
  version: '0.98.0',
  refuses: ['$'],
  isolated: true,
  replies: true,
  models: [
    { id: 'default', label: 'Default', efforts: [] },
    { id: 'gpt-6.2-sol', label: 'gpt-6.2-sol', efforts: [] },
  ],
  efforts: [],
  ...over,
})
const plugin = { id: 'agentloft.codex', name: 'Codex', version: '1.0.0', scope: 'app', source: { kind: 'bundled', path: '/b' }, on: ['p1'], state: 'ok', guestAware: false, hosts: [], permissions: [], grants: [] } as unknown as PluginInfo
const project = { id: 'p1', name: 'harbor-api', color: 'blue' as const, open: true, folder: null }
const agent = (over: Partial<TabAgent> = {}): TabAgent => ({ agent: 'codex', label: 'Codex', mark: 'X', status: 'busy', isolated: false, adapter: 'agentloft.codex', queued: 0, freshOffer: false, ...over })

function mount(over: { agents?: AgentInfo[]; queue?: unknown } = {}) {
  const r = renderInApp(<AgentsSection from={project} />, {
    live: true,
    projects: [project],
    plugins: [plugin],
    settings: {} as never,
    tabs: [tab(4, 'api docs', { kind: 'agent', agent: agent({ queued: 1 }) }), tab(5, 'notes', { kind: 'agent', agent: agent({ status: 'waiting' }) }), tab(6, 'zsh')],
    answer: (m) =>
      m === 'agents.list'
        ? { agents: over.agents ?? [info()] }
        : m === 'agents.queue'
          ? (over.queue ?? { queued: [{ send: 's1', from: { kind: 'plugin', plugin: 'mail', name: 'Mail' }, preview: 'x' }] })
          : undefined,
  })
  return r
}
const flush = () => act(async () => {})

describe('Settings › Agents over the session', () => {
  it('a row from the daemon’s list, with its plugin', async () => {
    mount()
    await flush()
    const row = screen.getByRole('article', { name: 'Codex' })
    expect(row.textContent).toContain('0.98.0 · signed in · 1 model')
    expect(row.textContent).toContain('Codex plugin 1.0.0, bundled with agentloft')
  })

  it('Check again asks the daemon for that agent', async () => {
    const r = mount()
    await flush()
    fireEvent.click(within(screen.getByRole('article', { name: 'Codex' })).getByRole('button', { name: 'Check again' }))
    expect(r.calls.at(-1)).toEqual({ method: 'agents.check', params: { agent: 'codex' } })
  })

  it('not approved yet: its Plugin page is the Plugins list, where it waits for its approval', async () => {
    mount({ agents: [info({ state: 'notApproved' })] })
    await act(async () => {})
    fireEvent.click(within(screen.getByRole('article', { name: 'Codex' })).getByRole('button', { name: 'Plugin page' }))
    expect(currentRoute()).toEqual({ page: 'settings', section: 'plugins' })
  })

  it('turning it off asks first, naming the agents running here and the texts dropped', async () => {
    const r = mount()
    await flush()
    fireEvent.click(screen.getByRole('switch', { name: 'Codex: on in harbor-api' }))
    await flush()
    expect(screen.getByRole('heading', { name: 'Turn Codex off in harbor-api?' })).toBeTruthy()
    const body = document.querySelector('.al-dialog-body')!.textContent!
    expect(body).toContain('2 Codex agents run here.')
    expect(body).toContain('1 text waiting for “api docs” is dropped')
    expect(body).toContain('Mail sent it')
    expect(r.calls.some((c) => c.method === 'plugin.enable')).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: 'Turn off' }))
    expect(r.calls.at(-1)).toEqual({ method: 'plugin.enable', params: { plugin: 'agentloft.codex', project: 'p1', on: false } })
  })

  it('turning it on here needs no question', async () => {
    const r = mount({ agents: [info()] })
    r.update((m) => ({ ...m, plugins: [{ ...plugin, on: [] }] }))
    await flush()
    fireEvent.click(screen.getByRole('button', { name: 'Turn Codex on here' }))
    expect(r.calls.at(-1)).toEqual({ method: 'plugin.enable', params: { plugin: 'agentloft.codex', project: 'p1', on: true } })
  })

  it('not signed in: starts it in a tab of this project to sign in', async () => {
    const r = mount({ agents: [info({ state: 'notSignedIn' })] })
    await flush()
    fireEvent.click(screen.getByRole('button', { name: 'Start Codex to sign in' }))
    expect(r.calls.at(-1)).toMatchObject({ method: 'terminal.open', params: { project: 'p1', launch: { kind: 'agent', agent: 'codex' } } })
  })
})

describe('the Agents page’s mark in the Settings list', () => {
  it('a dot when an agent cannot start as it is, naming why', async () => {
    renderInApp(<AgentsTail />, { live: true, settings: {} as never, answer: (m) => (m === 'agents.list' ? { agents: [info({ state: 'notInstalled' }), info({ id: 'claude', label: 'Claude Code' })] } : undefined) })
    await flush()
    expect(screen.getByRole('img').getAttribute('aria-label')).toBe('Codex: not installed')
  })

  it('none when every agent can start', async () => {
    const { container } = renderInApp(<AgentsTail />, { live: true, settings: {} as never, answer: (m) => (m === 'agents.list' ? { agents: [info()] } : undefined) })
    await flush()
    expect(container.textContent).toBe('')
  })
})

describe('the words once an agent is off here', () => {
  it('count its running agents, one or many, and say nothing of none', () => {
    expect(offWords('Codex', 'harbor', 1)).toBe('Codex is off in harbor. Its 1 agent keeps running.')
    expect(offWords('Codex', 'harbor', 2)).toBe('Codex is off in harbor. Its 2 agents keep running.')
    expect(offWords('Codex', 'harbor', 0)).toBe('Codex is off in harbor.')
  })
})

describe("Settings › Agents' Start to sign in in the desktop app", () => {
  it("says why when another project's window does not open", async () => {
    // Settings opened from a window with no project: the agent starts in the first open project, shown in its window.
    app.bridge = {
      platform: 'mac',
      windows: async () => [{ window: 1, project: null, here: true }, { window: 2, project: 'p1', here: false }],
      openProject: async () => Promise.reject(new Error('agentloft opens at most 32 windows: close one first')),
    }
    renderInApp(<AgentsSection from={null} />, {
      live: true,
      projects: [project],
      plugins: [plugin],
      settings: {} as never,
      tabs: [],
      answer: (m) => (m === 'agents.list' ? { agents: [info({ state: 'notSignedIn' })] } : m === 'terminal.open' ? { terminal: 9 } : undefined),
    })
    await flush()
    fireEvent.click(screen.getByRole('button', { name: 'Start Codex to sign in' }))
    await flush()
    await flush()
    expect(app.toasts).toEqual([{ text: 'The tab was not shown: agentloft opens at most 32 windows: close one first', error: true }])
  })
})
