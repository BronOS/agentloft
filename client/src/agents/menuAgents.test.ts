import type { AgentInfo, MenuEntry } from '@agentloft/sdk/protocol.gen.ts'
import { describe, expect, it } from 'vitest'
import { dismissedAfter, firstReady, unlisted } from './menuAgents.ts'

const agent = (id: string, plugin: string, state: AgentInfo['state'] = 'ready'): AgentInfo =>
  ({ id, plugin, label: id.toUpperCase(), mark: id[0]!.toUpperCase(), state, refuses: [], isolated: false, replies: false, models: [], efforts: [] }) as AgentInfo
const entry = (id: string, agentId: string): MenuEntry => ({ id, label: agentId, launch: { kind: 'agent', agent: agentId }, scope: 'all', place: 'tab' })

describe('agents the New tab menu has no entry for', () => {
  const agents = [agent('claude', 'agentloft.claude'), agent('qa', 'test.agent'), agent('kite', 'example.kite'), agent('codex', 'agentloft.codex', 'notApproved')]
  const plugins = [
    { id: 'agentloft.claude', on: ['p1'] },
    { id: 'test.agent', on: ['p1'] },
    { id: 'example.kite', on: [] },
  ]

  it('are each agent on here with no entry, in the daemon’s order, as an entry to start a tab', () => {
    const got = unlisted([entry('e1', 'claude')], agents, plugins, 'p1')
    expect(got.map((e) => e.launch)).toEqual([
      { kind: 'agent', agent: 'qa' },
      // Bundled and not approved yet: no plugin is installed, so nothing says it is off.
      { kind: 'agent', agent: 'codex' },
    ])
    expect(got[0]).toMatchObject({ label: 'QA', scope: 'all', place: 'tab' })
  })

  it('skip an agent the person removed from the menu', () => {
    expect(unlisted([], agents, plugins, 'p1', ['qa']).map((e) => e.label)).toEqual(['CLAUDE', 'CODEX'])
  })

  it('skip an agent whose plugin is off here, and come to nothing before the list arrives', () => {
    expect(unlisted([], agents, plugins, 'p1').map((e) => e.label)).not.toContain('KITE')
    expect(unlisted([], null, plugins, 'p1')).toEqual([])
  })
})

describe('the agent the Send popover offers to start', () => {
  const plugins = [{ id: 'test.agent', on: ['p1'] }, { id: 'agentloft.codex', on: [] }]
  const qa = agent('qa', 'test.agent')
  const codex = agent('codex', 'agentloft.codex')

  it('is the first entry whose agent can start here, past one with no plugin and one off here', () => {
    const got = firstReady([entry('c', 'claude'), entry('x', 'codex'), entry('q', 'qa')], [qa, codex], plugins, 'p1')
    expect(got?.launch).toEqual({ kind: 'agent', agent: 'qa' })
    expect(got?.id).toBe('q')
  })

  it('else an agent ready here with no entry yet, else the first agent entry as it is', () => {
    expect(firstReady([entry('c', 'claude')], [qa], plugins, 'p1')?.launch).toEqual({ kind: 'agent', agent: 'qa' })
    expect(firstReady([entry('c', 'claude')], [], plugins, 'p1')?.id).toBe('c')
    expect(firstReady([], [], plugins, 'p1')).toBeUndefined()
  })
})

describe('the agents the person removed from the New tab menu', () => {
  const shell: MenuEntry = { id: 's', label: 'Shell', launch: { kind: 'shell' }, scope: 'all', place: 'tab' }

  it('gain an agent whose last entry was removed, not one that keeps another entry', () => {
    const before = [shell, entry('a', 'qa'), entry('b', 'kite'), entry('c', 'kite')]
    expect(dismissedAfter(before, [shell, entry('c', 'kite')], [])).toEqual(['qa'])
  })

  it('lose an agent added back, and stay as they are when nothing changes for agents', () => {
    expect(dismissedAfter([shell], [shell, entry('a', 'qa')], ['qa', 'kite'])).toEqual(['kite'])
    expect(dismissedAfter([shell, entry('a', 'qa')], [entry('a', 'qa'), shell], ['kite'])).toBeNull()
  })
})
