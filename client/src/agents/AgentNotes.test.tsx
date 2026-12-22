import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AgentNotes, type AgentNotesProps } from './AgentNotes.tsx'

afterEach(cleanup)

const acts = () => ({
  restartPlugin: vi.fn(),
  turnOn: vi.fn(),
  showLog: vi.fn(),
  checkSetup: vi.fn(),
  findPlugin: vi.fn(),
  clearQueue: vi.fn(),
  fresh: vi.fn(),
  resume: vi.fn(),
})
const base = (over: Partial<AgentNotesProps> = {}): AgentNotesProps => ({ title: 'webhooks', agent: 'Claude Code', project: 'harbor-api', why: null, queued: 0, queue: null, freshOffer: false, acts: acts(), ...over })
const text = () => document.body.textContent ?? ''

describe('agent notices', () => {
  it('shows nothing when all is well', () => {
    const { container } = render(<AgentNotes {...base()} />)
    expect(container.textContent).toBe('')
  })

  it('a stopped plugin: why, and Restart plugin', () => {
    const p = base({ why: 'adapterFailed' })
    render(<AgentNotes {...p} />)
    expect(text()).toContain('Claude Code’s plugin stopped')
    // Why, in the words of the plugin's own page: the supervisor stopped trying after it crashed again and again.
    expect(text()).toContain('It crashed again and again, so agentloft stopped trying. Until it runs, agentloft cannot tell what webhooks is doing and sends it nothing.')
    expect(text()).toContain('The agent itself keeps running.')
    fireEvent.click(screen.getByRole('button', { name: 'Restart plugin' }))
    expect(p.acts.restartPlugin).toHaveBeenCalled()
  })

  it('the plugin off here: Turn it on here', () => {
    const p = base({ why: 'adapterOff' })
    render(<AgentNotes {...p} />)
    expect(text()).toContain('The Claude Code plugin is off in harbor-api')
    fireEvent.click(screen.getByRole('button', { name: 'Turn Claude Code on here' }))
    expect(p.acts.turnOn).toHaveBeenCalled()
  })

  it('no status yet: check its setup', () => {
    render(<AgentNotes {...base({ why: 'noStatusYet' })} />)
    expect(text()).toContain('No status from Claude Code yet')
    expect(screen.getByRole('button', { name: 'Check Claude Code’s setup' })).toBeTruthy()
  })

  it('a new session on offer with no reason given is not a failed resume: the tab’s exit notice offers it', () => {
    render(<AgentNotes {...base({ freshOffer: true })} />)
    expect(text()).not.toContain('did not resume')
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('resuming offers a new session; a failed resume makes it the first choice', () => {
    const p = base({ why: 'resuming' })
    const { rerender } = render(<AgentNotes {...p} />)
    expect(text()).toContain('Resuming the session from before the restart')
    fireEvent.click(screen.getByRole('button', { name: 'Start a new session' }))
    expect(p.acts.fresh).toHaveBeenCalled()
    rerender(<AgentNotes {...p} why="resumeFailed" freshOffer code={1} />)
    expect(text()).toContain('The session did not resume')
    expect(text()).toContain('Claude Code exited soon after resuming (code 1). Its last output is below.')
    const buttons = screen.getAllByRole('button').map((b) => [b.textContent, b.classList.contains('al-primary')])
    expect(buttons).toEqual([
      ['Start a new session', true],
      ['Resume again', false],
    ])
  })

  it('says nothing aloud: only “needs you” is announced', () => {
    render(<AgentNotes {...base({ why: 'adapterFailed', queued: 1 })} />)
    expect(document.querySelector('[role="alert"], [role="status"], [aria-live]')).toBeNull()
  })

  it('every reason the daemon gives has words, and one it does not know shows nothing', () => {
    for (const why of ['noAdapter', 'replaying', 'adapterOff', 'adapterRestarting', 'adapterFailed', 'noStatusYet', 'resuming', 'resumeFailed', 'noSession', 'startFailed', 'guestStarted', 'deliveryNotStarted']) {
      const { container, unmount } = render(<AgentNotes {...base({ why })} />)
      expect(container.textContent, why).not.toBe('')
      unmount()
    }
    const { container } = render(<AgentNotes {...base({ why: 'somethingNew' })} />)
    expect(container.textContent).toBe('')
  })

  it('texts waiting: from whom, and Don’t send them', () => {
    const p = base({
      queued: 2,
      queue: [
        { send: 's1', from: { plugin: 'mail', name: 'Mail' }, preview: 'Deploy window moved to Thursday' },
        { send: 's2', from: 'you', preview: 'and check the retry cap' },
      ],
    })
    render(<AgentNotes {...p} />)
    expect(text()).toContain('2 texts wait for webhooks')
    expect(text()).toContain('From Mail: “Deploy window moved to Thursday”')
    expect(text()).toContain('From you: “and check the retry cap”')
    expect(text()).toContain('They go in one at a time, each when it waits for you.')
    fireEvent.click(screen.getByRole('button', { name: 'Don’t send them' }))
    expect(p.acts.clearQueue).toHaveBeenCalled()
  })

  it('texts waiting for the person’s draft say so, and how to free them', () => {
    render(<AgentNotes {...base({ queued: 1, why: 'waitingForDraft' })} />)
    expect(text()).toContain('1 text waits for webhooks: waiting for your draft')
    expect(text()).toContain('Enter or Ctrl-C')
  })

  it('a text the agent did not start on: press Enter in its tab, or Ctrl-C', () => {
    render(<AgentNotes {...base({ why: 'deliveryNotStarted' })} />)
    expect(text()).toContain('Claude Code did not start on the text')
    expect(text()).toContain('Press Enter in webhooks to send it, or Ctrl-C to clear it.')
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('texts waiting behind a text the agent did not start on wait for it, not for the person', () => {
    render(<AgentNotes {...base({ queued: 2, why: 'deliveryNotStarted' })} />)
    expect(text()).toContain('2 texts wait for webhooks: waiting for the text before them')
    expect(text()).not.toContain('each when it waits for you')
  })

  it('texts waiting for the turn the person started say so', () => {
    render(<AgentNotes {...base({ queued: 1, why: 'waitingForTurn' })} />)
    expect(text()).toContain('1 text waits for webhooks: waiting for your turn to start')
  })
})
