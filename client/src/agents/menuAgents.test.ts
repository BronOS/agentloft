import type { AgentInfo, MenuEntry } from '@agentloft/sdk/protocol.gen.ts'
import { describe, expect, it } from 'vitest'
import { unlisted } from './menuAgents.ts'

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

  it('skip an agent whose plugin is off here, and come to nothing before the list arrives', () => {
    expect(unlisted([], agents, plugins, 'p1').map((e) => e.label)).not.toContain('KITE')
    expect(unlisted([], null, plugins, 'p1')).toEqual([])
  })
})
