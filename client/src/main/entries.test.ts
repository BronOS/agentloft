import type { AgentInfo } from '@agentloft/sdk/protocol.gen.ts'
import { describe, expect, it } from 'vitest'
import { launchHint } from './entries.ts'

const claude: AgentInfo = {
  id: 'claude',
  plugin: 'agentloft.claude',
  label: 'Claude Code',
  mark: 'C',
  state: 'ready',
  refuses: [],
  isolated: false,
  replies: true,
  models: [{ id: 'default', label: 'Default' }, { id: 'opus', label: 'Opus' }],
  efforts: [],
}

describe('an entry’s hint', () => {
  it('names an agent entry’s model', () => {
    expect(launchHint({ kind: 'agent', agent: 'claude', model: 'opus' }, [claude], 'Claude Code')).toBe('Opus')
  })
  it('names its agent when the entry has a name of its own', () => {
    expect(launchHint({ kind: 'agent', agent: 'claude' }, [claude], 'Reviewer')).toBe('Claude Code')
  })
  it('says nothing that would repeat the entry’s name', () => {
    expect(launchHint({ kind: 'agent', agent: 'claude' }, [claude], 'Claude Code')).toBe('')
  })
  it('a shell or a command is told as before', () => {
    expect(launchHint({ kind: 'shell' }, null, 'Shell')).toBe('login shell')
    expect(launchHint({ kind: 'command', argv: ['pnpm', 'dev'] }, null, 'pnpm dev')).toBe('pnpm dev')
  })
})
