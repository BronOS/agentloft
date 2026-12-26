import type { AgentInfo } from '@agentloft/sdk/protocol.gen.ts'
import { act, cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { App, type AppContext } from '../context.ts'
import { fromSnapshot } from '../session/model.ts'
import { agentGlyph, agentHint, useAgents } from './agents.ts'

afterEach(cleanup)

const info = (id: string, state: AgentInfo['state']): AgentInfo => ({ id, plugin: `agentloft.${id}`, label: id, mark: id[0]!.toUpperCase(), state, refuses: [], isolated: true, replies: true, models: [], efforts: [] })

/** A session whose clients come and go, and whose events the test sends. */
function rig(lists: AgentInfo[][]) {
  let asks = 0
  const handlers = new Map<string, (d: unknown) => void>()
  const clientListeners = new Set<(c: unknown) => void>()
  const newClient = () => ({ on: (topic: string, h: (d: unknown) => void) => (handlers.set(topic, h), () => handlers.delete(topic)) })
  let client: unknown = newClient()
  const session = {
    get client() {
      return client
    },
    onClient: (l: (c: unknown) => void) => (clientListeners.add(l), () => clientListeners.delete(l)),
    call: (method: string) => {
      if (method !== 'agents.list') return Promise.reject(new Error(method))
      return Promise.resolve({ agents: lists[Math.min(asks++, lists.length - 1)] })
    },
  }
  const reconnect = () => {
    client = newClient()
    for (const l of clientListeners) l(client)
  }
  const emit = (topic: string, d: unknown) => handlers.get(topic)?.(d)
  return { session, reconnect, emit, asks: () => asks }
}

function Show() {
  const agents = useAgents()
  return <output>{agents === null ? 'none' : agents.map((a) => `${a.id}:${a.state}`).join(',')}</output>
}

function mount(r: ReturnType<typeof rig>, guest = false) {
  const model = fromSnapshot({ seq: 0, me: guest ? 'guest' : 'owner', projects: [], tabs: [], layouts: [], settings: guest ? null : ({} as never), access: null, recent: null, plugins: null, views: [], pages: [], rooms: [], files: [], actions: null } as never)
  const value = { session: r.session, model, look: { theme: 'hearth', scheme: 'light' }, guest } as unknown as AppContext
  return render(
    <App.Provider value={value}>
      <Show />
      <Show />
    </App.Provider>,
  )
}
const shown = () => [...document.querySelectorAll('output')].map((o) => o.textContent)

describe('the agents list', () => {
  it('is asked once for every reader, and follows agents.changed', async () => {
    const r = rig([[info('claude', 'ready')]])
    mount(r)
    await act(async () => {})
    expect(shown()).toEqual(['claude:ready', 'claude:ready'])
    expect(r.asks()).toBe(1)
    act(() => r.emit('agents.changed', { agents: [info('claude', 'notSignedIn')] }))
    expect(shown()).toEqual(['claude:notSignedIn', 'claude:notSignedIn'])
  })

  it('is asked again on a new connection, and follows that connection’s events', async () => {
    const r = rig([[info('claude', 'ready')], [info('codex', 'ready')]])
    mount(r)
    await act(async () => {})
    await act(async () => r.reconnect())
    expect(shown()).toEqual(['codex:ready', 'codex:ready'])
    act(() => r.emit('agents.changed', { agents: [info('codex', 'failed')] }))
    expect(shown()).toEqual(['codex:failed', 'codex:failed'])
  })

  it('a guest asks for nothing', async () => {
    const r = rig([[info('claude', 'ready')]])
    mount(r, true)
    await act(async () => {})
    expect(r.asks()).toBe(0)
    expect(shown()).toEqual(['none', 'none'])
  })
})

describe('an agent entry', () => {
  const codex: AgentInfo = { ...info('codex', 'ready'), label: 'Codex', mark: 'X', models: [{ id: 'default', label: 'Default' }, { id: 'sol', label: 'gpt-6.2-sol' }] }
  it('is marked with its agent’s own mark, not its label’s first letter', () => {
    expect(agentGlyph({ kind: 'agent', agent: 'codex' }, [codex])).toBe('X')
  })
  it('before the agents arrive, with its agent’s initial', () => {
    expect(agentGlyph({ kind: 'agent', agent: 'codex' }, null)).toBe('C')
  })
  it('names its model, else its agent', () => {
    expect(agentHint({ kind: 'agent', agent: 'codex', model: 'sol' }, [codex])).toBe('gpt-6.2-sol')
    expect(agentHint({ kind: 'agent', agent: 'codex' }, [codex])).toBe('Codex')
  })
})
