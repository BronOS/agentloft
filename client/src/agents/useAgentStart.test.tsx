import type { AgentInfo } from '@agentloft/sdk/protocol.gen.ts'
import { act, cleanup, fireEvent, screen } from '@testing-library/react'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { renderInApp } from '../../test/app.tsx'
import { readiness } from './readiness.ts'
import { useAgentStart } from './useAgentStart.tsx'

afterEach(cleanup)
// A file of its own, fetched when it is first asked for.
beforeAll(() => import('../settings/plugins/Approve.tsx'))
beforeAll(() => {
  HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
    this.setAttribute('open', '')
  }
})

const info = (state: AgentInfo['state']): AgentInfo => ({ id: 'claude', plugin: 'agentloft.claude', label: 'Claude Code', mark: 'C', state, refuses: [], isolated: true, replies: true, models: [], efforts: [] })
const project = { id: 'p1', name: 'harbor', color: 'blue' as const, open: true, folder: null }

function Probe({ agent, on, start }: { agent: AgentInfo | undefined; on: boolean; start: () => void }) {
  const s = useAgentStart(project)
  return (
    <>
      <button type="button" onClick={() => s.choose(agent, readiness(agent, on), start)}>
        choose
      </button>
      <button type="button" onClick={() => agent && s.approve(agent)}>
        approve
      </button>
      {s.node}
    </>
  )
}

describe('choosing an agent row', () => {
  it('a ready agent starts at once', () => {
    const start = vi.fn()
    renderInApp(<Probe agent={info('ready')} on start={start} />, { live: true })
    fireEvent.click(screen.getByRole('button', { name: 'choose' }))
    expect(start).toHaveBeenCalled()
  })

  it('a bundled agent not approved yet: staged, approved in its own words, then started', async () => {
    vi.useFakeTimers()
    try {
      const start = vi.fn()
      const staged = { stage: 'st9', plugin: { id: 'agentloft.claude', name: 'Claude Code', version: '1.0.0' }, source: { kind: 'bundled', path: '/b' }, manifestHash: 'h', permissions: [], downgrade: false, guestAware: false }
      const r = renderInApp(<Probe agent={info('notApproved')} on={false} start={start} />, {
        live: true,
        projects: [project],
        answer: (m) => (m === 'plugin.stage' ? staged : m === 'plugin.approve' ? { plugin: { id: 'agentloft.claude', name: 'Claude Code', on: ['p1'] } } : undefined),
      })
      await act(async () => fireEvent.click(screen.getByRole('button', { name: 'choose' })))
      expect(r.calls.find((c) => c.method === 'plugin.stage')).toEqual({ method: 'plugin.stage', params: { source: { kind: 'bundled', id: 'agentloft.claude' } } })
      expect(screen.getByRole('heading', { name: 'Start Claude Code for the first time?' })).toBeTruthy()
      act(() => void vi.advanceTimersByTime(1000))
      await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Approve and start Claude Code' })))
      expect(r.calls.find((c) => c.method === 'plugin.approve')?.params).toMatchObject({ stage: 'st9', enableIn: 'p1' })
      expect(start).toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('approved from Settings › Agents: in its own words, on in every project, and nothing starts', async () => {
    vi.useFakeTimers()
    try {
      const start = vi.fn()
      const staged = { stage: 'st9', plugin: { id: 'agentloft.claude', name: 'Claude Code', version: '1.0.0' }, source: { kind: 'bundled', path: '/b' }, manifestHash: 'h', permissions: [], downgrade: false, guestAware: false }
      const r = renderInApp(<Probe agent={info('notApproved')} on={false} start={start} />, {
        live: true,
        projects: [project],
        answer: (m) => (m === 'plugin.stage' ? staged : m === 'plugin.approve' ? { plugin: { id: 'agentloft.claude', name: 'Claude Code', on: ['p1'] } } : undefined),
      })
      await act(async () => fireEvent.click(screen.getByRole('button', { name: 'approve' })))
      expect(screen.getByRole('heading', { name: 'Approve Claude Code?' })).toBeTruthy()
      expect(document.body.textContent).toContain('Approved once, it is on in every project.')
      act(() => void vi.advanceTimersByTime(1000))
      await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Approve' })))
      expect(r.calls.find((c) => c.method === 'plugin.approve')?.params).toMatchObject({ stage: 'st9', enableIn: 'p1' })
      expect(start).not.toHaveBeenCalled()
      expect(screen.queryByRole('heading', { name: 'Approve Claude Code?' })).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('not installed or off here: no start, the way out instead', () => {
    const start = vi.fn()
    const nav = vi.spyOn(history, 'pushState')
    renderInApp(<Probe agent={info('notInstalled')} on start={start} />, { live: true })
    fireEvent.click(screen.getByRole('button', { name: 'choose' }))
    expect(start).not.toHaveBeenCalled()
    expect(String(nav.mock.calls.at(-1)?.[2])).toContain('agents')
    nav.mockRestore()
  })
})
