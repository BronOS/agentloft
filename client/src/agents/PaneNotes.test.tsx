import type { TabAgent, TabInfo } from '@agentloft/sdk/protocol.gen.ts'
import { act, cleanup, fireEvent, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { renderInApp, tab } from '../../test/app.tsx'
import { PaneNotes } from './PaneNotes.tsx'

afterEach(cleanup)

const agent = (over: Partial<TabAgent> = {}): TabAgent => ({ agent: 'claude', label: 'Claude Code', mark: 'C', status: 'busy', isolated: false, adapter: 'agentloft.claude', queued: 0, freshOffer: false, ...over })
const t = (over: Partial<TabAgent> = {}): TabInfo => tab(4, 'webhooks', { kind: 'agent', agent: agent(over) })
const flush = () => act(async () => {})

describe('an agent pane’s notices', () => {
  it('a stopped plugin: Restart plugin restarts the adapter', () => {
    const r = renderInApp(<PaneNotes tab={t({ why: 'adapterFailed', status: 'unknown' })} project="p1" />, { live: true })
    fireEvent.click(screen.getByRole('button', { name: 'Restart plugin' }))
    expect(r.calls.at(-1)).toEqual({ method: 'plugin.restart', params: { plugin: 'agentloft.claude' } })
  })

  it('the plugin off here: turns it on in this project only', () => {
    const r = renderInApp(<PaneNotes tab={t({ why: 'adapterOff', status: 'unknown' })} project="p1" />, { live: true })
    fireEvent.click(screen.getByRole('button', { name: 'Turn Claude Code on here' }))
    expect(r.calls.at(-1)).toEqual({ method: 'plugin.enable', params: { plugin: 'agentloft.claude', project: 'p1', on: true } })
  })

  it('a failed resume: a new session, or resume again', () => {
    const r = renderInApp(<PaneNotes tab={t({ why: 'resumeFailed', status: 'exited', freshOffer: true })} project="p1" />, { live: true })
    fireEvent.click(screen.getByRole('button', { name: 'Start a new session' }))
    expect(r.calls.at(-1)).toEqual({ method: 'terminal.restart', params: { terminal: 4, fresh: true } })
    fireEvent.click(screen.getByRole('button', { name: 'Resume again' }))
    expect(r.calls.at(-1)).toEqual({ method: 'terminal.restart', params: { terminal: 4 } })
  })

  it('texts waiting: asks for the queue while shown, and clears it', async () => {
    const r = renderInApp(<PaneNotes tab={t({ queued: 1 })} project="p1" />, {
      live: true,
      answer: (m) => (m === 'agents.queue' ? { queued: [{ send: 's1', from: { kind: 'plugin', plugin: 'mail', name: 'Mail' }, preview: 'Deploy moved' }] } : undefined),
    })
    await flush()
    expect(r.calls.find((c) => c.method === 'agents.queue')).toEqual({ method: 'agents.queue', params: { terminal: 4 } })
    expect(document.body.textContent).toContain('From Mail: “Deploy moved”')
    fireEvent.click(screen.getByRole('button', { name: 'Don’t send it' }))
    expect(r.calls.at(-1)).toEqual({ method: 'agents.clear', params: { terminal: 4 } })
  })

  it('texts waiting when the window has no connection yet: asked for again once it connects', async () => {
    let connected = false
    const r = renderInApp(<PaneNotes tab={t({ queued: 2 })} project="p1" />, {
      answer: (m) => {
        if (!connected) throw new Error('not connected to agentloft')
        return m === 'agents.queue'
          ? { queued: [{ send: 's1', from: { kind: 'plugin', plugin: 'mail', name: 'Mail' }, preview: 'Deploy moved' }, { send: 's2', from: { kind: 'you' }, preview: 'Rebase' }] }
          : undefined
      },
    })
    await flush()
    expect(document.body.textContent).not.toContain('Deploy moved')
    connected = true
    act(() => r.setClient('new'))
    await flush()
    expect(document.body.textContent).toContain('From Mail: “Deploy moved”')
    expect(document.body.textContent).toContain('From you: “Rebase”')
  })

  it('asks for no queue when nothing waits', async () => {
    const r = renderInApp(<PaneNotes tab={t()} project="p1" />, { live: true })
    await flush()
    expect(r.calls.some((c) => c.method === 'agents.queue')).toBe(false)
  })

  it('a guest sees none of it', () => {
    const { container } = renderInApp(<PaneNotes tab={t({ why: 'adapterFailed' })} project="p1" />, { live: true, guest: true })
    expect(container.textContent).toBe('')
  })

  it('a tab with no agent shows nothing', () => {
    const { container } = renderInApp(<PaneNotes tab={tab(4, 'zsh')} project="p1" />, { live: true })
    expect(container.textContent).toBe('')
  })
})
