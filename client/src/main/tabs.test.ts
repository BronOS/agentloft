import type { TabAgent } from '@agentloft/sdk/protocol.gen.ts'
import { describe, expect, it } from 'vitest'
import { tab } from '../../test/app.tsx'
import { needsYou, tabStatus } from './tabs.ts'

const agent = (over: Partial<TabAgent> = {}): TabAgent => ({ agent: 'claude', label: 'Claude Code', mark: 'C', status: 'busy', isolated: false, queued: 0, freshOffer: false, ...over })

describe('a tab’s status', () => {
  it('a shell that runs shows none', () => {
    expect(tabStatus(tab(1, 'zsh'))).toBeNull()
  })

  it('an agent shows what its agent is doing, in the window’s words', () => {
    expect(tabStatus(tab(1, 'webhooks', { kind: 'agent', agent: agent({ status: 'busy' }) }))).toEqual({ st: 'busy', label: 'working' })
    expect(tabStatus(tab(1, 'webhooks', { kind: 'agent', agent: agent({ status: 'needsYou' }) }))).toEqual({ st: 'needs-you', label: 'needs you' })
    expect(tabStatus(tab(1, 'webhooks', { kind: 'agent', agent: agent({ status: 'thinking' as never }) }))).toEqual({ st: 'unknown', label: 'unknown' })
  })

  it('an agent that is resuming says so', () => {
    expect(tabStatus(tab(1, 'webhooks', { kind: 'agent', state: { kind: 'resuming' }, agent: agent({ status: 'starting', why: 'resuming' }) }))).toEqual({ st: 'starting', label: 'resuming' })
  })

  it('an ended terminal says how it ended, agent or not', () => {
    expect(tabStatus(tab(1, 'webhooks', { kind: 'agent', state: { kind: 'exited', code: 1, closed: false }, agent: agent({ status: 'exited' }) }))).toEqual({ st: 'exited', label: 'exited with code 1' })
  })

  it('needs you is the agent’s own status, nothing else', () => {
    expect(needsYou(tab(1, 'zsh'))).toBe(false)
    expect(needsYou(tab(1, 'webhooks', { kind: 'agent', agent: agent({ status: 'needsYou' }) }))).toBe(true)
    expect(needsYou(tab(1, 'webhooks', { kind: 'agent', agent: agent({ status: 'waiting' }) }))).toBe(false)
  })
})
