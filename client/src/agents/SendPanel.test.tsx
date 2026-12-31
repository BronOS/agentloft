import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { orderTargets, SendPanel } from './SendPanel.tsx'
import type { SendTarget } from './sendWords.ts'

afterEach(cleanup)
// happy-dom draws no top layer: a shown popover dialog is marked open so its contents can be found by role.
beforeAll(() => {
  HTMLElement.prototype.showPopover = function (this: HTMLElement) {
    this.setAttribute('open', '')
  }
})
beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

const t = (terminal: number, title: string, status: SendTarget['status'], model = 'Opus 5.5'): SendTarget => ({ terminal, title, mark: 'C', model, status })
const targets = [t(1, 'webhooks', 'busy'), t(2, 'rate limiter', 'waiting'), t(3, 'openapi types', 'exited'), t(4, 'triage', 'unknown'), t(5, 'migrations', 'needs-you')]
const base = { plugin: 'Mail', project: 'harbor-api', text: 'Deploy window moved to Thursday.', targets, outcome: null, onSend: () => {}, onClose: () => {}, onDontSend: () => {} }

describe('the targets', () => {
  it('lists the ones that can take a text first, the preselected one at the top of those', () => {
    expect(orderTargets(targets, 5).map((x) => x.terminal)).toEqual([5, 1, 2, 3, 4])
    expect(orderTargets(targets, null).map((x) => x.terminal)).toEqual([1, 2, 5, 3, 4])
  })

  it('never preselects an agent that cannot take it', () => {
    render(<SendPanel {...base} preselect={3} />)
    expect((screen.getByRole('radio', { name: /webhooks/ }) as HTMLInputElement).checked).toBe(true)
    expect((screen.getByRole('radio', { name: /openapi types/ }) as HTMLInputElement).disabled).toBe(true)
    expect((screen.getByRole('radio', { name: /triage/ }) as HTMLInputElement).disabled).toBe(true)
  })

  it('the view’s default tab cannot take a text: no other agent is checked for the person, and Send waits for a pick', () => {
    const onSend = vi.fn()
    render(<SendPanel {...base} dflt={{ terminal: 3 }} preselect={3} onSend={onSend} />)
    expect(screen.getAllByRole('radio').some((x) => (x as HTMLInputElement).checked)).toBe(false)
    expect(screen.getByRole('radio', { name: /openapi types/ }).closest('label')!.textContent).toContain('this view’s tab')
    expect(screen.getByText('openapi types can’t take a text now. Pick an agent to send to.')).toBeTruthy()
    act(() => void vi.advanceTimersByTime(1000))
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    expect(onSend).not.toHaveBeenCalled()
  })

  it('says when each one would get the text', () => {
    render(<SendPanel {...base} />)
    expect(screen.getByRole('radio', { name: /rate limiter/ }).closest('label')!.textContent).toContain('waiting: goes in now')
    expect(screen.getByRole('radio', { name: /webhooks/ }).closest('label')!.textContent).toContain('working: it waits')
  })
})

describe('Send', () => {
  it('is armed only after a second: a click before that sends nothing', () => {
    const onSend = vi.fn()
    render(<SendPanel {...base} onSend={onSend} />)
    const send = screen.getByRole('button', { name: /^Send to/ })
    expect(send.getAttribute('aria-disabled')).toBe('true')
    fireEvent.click(send)
    expect(onSend).not.toHaveBeenCalled()
    act(() => vi.advanceTimersByTime(1000))
    expect(send.hasAttribute('aria-disabled')).toBe(false)
    fireEvent.click(send)
    expect(onSend).toHaveBeenCalledWith(1)
  })

  it('takes no Enter or Space before it is armed, and never a held key', () => {
    render(<SendPanel {...base} />)
    const send = screen.getByRole('button', { name: /^Send to/ })
    const early = fireEvent.keyDown(send, { key: 'Enter' })
    expect(early).toBe(false)
    act(() => vi.advanceTimersByTime(1000))
    expect(fireEvent.keyDown(send, { key: ' ', repeat: true })).toBe(false)
    expect(fireEvent.keyDown(send, { key: 'Enter' })).toBe(true)
  })

  it('sends to the agent the person picks', () => {
    const onSend = vi.fn()
    render(<SendPanel {...base} onSend={onSend} />)
    fireEvent.click(screen.getByRole('radio', { name: /rate limiter/ }))
    act(() => vi.advanceTimersByTime(1000))
    fireEvent.click(screen.getByRole('button', { name: 'Send to rate limiter' }))
    expect(onSend).toHaveBeenCalledWith(2)
  })

  it('does not take the focus when it opens', () => {
    const before = document.activeElement
    render(<SendPanel {...base} />)
    expect(document.activeElement).toBe(before)
  })
})

describe('the text', () => {
  it('shows the plugin’s text read only, and who it is from', () => {
    render(<SendPanel {...base} />)
    const region = screen.getByRole('region', { name: 'The text from Mail' })
    expect(region.textContent).toBe('Deploy window moved to Thursday.')
    expect(screen.queryByRole('textbox')).toBeNull()
  })

  it('waits for a text the plugin has not given yet, and Send waits with it', () => {
    render(<SendPanel {...base} text={null} />)
    expect(screen.getByText('Asking Mail for the text…')).toBeTruthy()
    act(() => vi.advanceTimersByTime(2000))
    expect(screen.getByRole('button', { name: /^Send to/ }).getAttribute('aria-disabled')).toBe('true')
  })
})

describe('no agent here', () => {
  it('says so and offers to start one', () => {
    const onStart = vi.fn()
    render(<SendPanel {...base} targets={[]} startLabel="Start Claude Code" onStart={onStart} />)
    expect(screen.getByText('No agent in harbor-api to send it to')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Start Claude Code' }))
    expect(onStart).toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: /^Send/ })).toBeNull()
  })
})

describe('the outcome', () => {
  const sent = { ...base, sent: targets[0]! }
  it('waits with Don’t send', () => {
    const onDontSend = vi.fn()
    render(<SendPanel {...sent} outcome={{ kind: 'waiting' }} onDontSend={onDontSend} />)
    expect(screen.getByRole('status').textContent).toContain('Waiting: webhooks is working')
    fireEvent.click(screen.getByRole('button', { name: 'Don’t send' }))
    expect(onDontSend).toHaveBeenCalled()
  })

  it('held by the person’s draft, it says so, not that the agent works', () => {
    const drafting = { ...targets[1]!, why: 'waitingForDraft' }
    render(<SendPanel {...sent} sent={drafting} targets={[drafting]} outcome={{ kind: 'waiting' }} />)
    const s = screen.getByRole('status').textContent
    expect(s).toContain('Waiting for your draft in rate limiter')
    expect(s).toContain('Enter or Ctrl-C')
    expect(s).not.toContain('is working')
  })

  it('held for the person’s own turn, it says so', () => {
    const turn = { ...targets[1]!, why: 'waitingForTurn' }
    render(<SendPanel {...sent} sent={turn} targets={[turn]} outcome={{ kind: 'waiting' }} />)
    const s = screen.getByRole('status').textContent
    expect(s).toContain('Waiting for your turn in rate limiter')
    expect(s).toContain('You just sent rate limiter something. The text goes in once the turn it starts has ended.')
    expect(s).not.toContain('about to take it')
  })

  it('waiting for its turn while the agent waits too: never “is working”', () => {
    render(<SendPanel {...sent} sent={targets[1]!} targets={[targets[1]!]} outcome={{ kind: 'waiting' }} />)
    expect(screen.getByRole('status').textContent).toContain('Waiting: rate limiter is about to take it')
  })

  it('says when in the system’s own format, the one the reply page and the about line use', () => {
    const at = new Date(2026, 11, 21, 0, 36)
    render(<SendPanel {...sent} outcome={{ kind: 'delivered', at }} />)
    expect(screen.getByRole('status').textContent).toContain(`Delivered to webhooks at ${at.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`)
  })

  it('says delivered, and when', () => {
    render(<SendPanel {...sent} outcome={{ kind: 'delivered', at: new Date(2026, 11, 20, 12, 7) }} />)
    expect(screen.getByRole('status').textContent).toContain(`Delivered to webhooks at ${new Date(2026, 11, 20, 12, 7).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`)
    expect(screen.getByRole('status').textContent).toContain('Mail was told.')
  })

  it('says why a text was refused or dropped', () => {
    const { rerender } = render(<SendPanel {...sent} text="/deploy now" outcome={{ kind: 'refused', reason: 'prefix' }} />)
    expect(screen.getByRole('status').textContent).toContain('Refused: the text starts with “/”')
    rerender(<SendPanel {...sent} outcome={{ kind: 'dropped', reason: 'cancelled' }} />)
    expect(screen.getByRole('status').textContent).toContain('You chose Don’t send.')
    rerender(<SendPanel {...sent} outcome={{ kind: 'dropped', reason: 'closed' }} />)
    expect(screen.getByRole('status').textContent).toContain('webhooks closed before it was waiting.')
    rerender(<SendPanel {...sent} outcome={{ kind: 'dropped', reason: 'somethingNew' }} />)
    expect(screen.getByRole('status').textContent).toContain('Dropped: not sent')
  })
})

describe('a panel left open', () => {
  it('still tells the outcome when the agent it went to has closed', () => {
    render(<SendPanel {...base} targets={targets.slice(1)} sent={targets[0]!} outcome={{ kind: 'dropped', reason: 'closed' }} />)
    expect(screen.getByRole('status').textContent).toContain('webhooks closed before it was waiting.')
    expect(screen.queryByRole('radio')).toBeNull()
  })

  it('arms Send a second after the text arrives, not after the panel opened', () => {
    const onSend = vi.fn()
    const { rerender } = render(<SendPanel {...base} text={null} onSend={onSend} />)
    act(() => vi.advanceTimersByTime(3000))
    rerender(<SendPanel {...base} onSend={onSend} />)
    const send = screen.getByRole('button', { name: /^Send to/ })
    expect(send.getAttribute('aria-disabled')).toBe('true')
    fireEvent.click(send)
    expect(onSend).not.toHaveBeenCalled()
    act(() => vi.advanceTimersByTime(1000))
    fireEvent.click(send)
    expect(onSend).toHaveBeenCalledWith(1)
  })

  it('never moves to another agent on its own: when the picked one exits, Send waits for the person’s next pick', () => {
    const onSend = vi.fn()
    const { rerender } = render(<SendPanel {...base} onSend={onSend} />)
    act(() => vi.advanceTimersByTime(1000))
    rerender(<SendPanel {...base} targets={[t(1, 'webhooks', 'exited'), ...targets.slice(1)]} onSend={onSend} />)
    expect(screen.queryByRole('button', { name: 'Send to rate limiter' })).toBeNull()
    const send = screen.getByRole('button', { name: /^Send/ })
    expect(send.getAttribute('aria-disabled')).toBe('true')
    fireEvent.click(send)
    expect(onSend).not.toHaveBeenCalled()
    expect(screen.getAllByRole('radio').filter((r) => (r as HTMLInputElement).checked)).toEqual([])
    // Why, in words shown in the panel and read with Send.
    expect(document.getElementById(send.getAttribute('aria-describedby')!)!.textContent).toBe('webhooks can no longer take it. Pick an agent to send to.')
    // The person picks another: that is theirs, and Send takes it at once.
    fireEvent.click(screen.getByRole('radio', { name: /rate limiter/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Send to rate limiter' }))
    expect(onSend).toHaveBeenCalledWith(2)
  })

  it('the preselected agent stays the one: another coming to the top of the list does not take its place', () => {
    const onSend = vi.fn()
    const { rerender } = render(<SendPanel {...base} onSend={onSend} />)
    act(() => vi.advanceTimersByTime(1000))
    // migrations is preselected now (a new `to`), but the person saw webhooks checked.
    rerender(<SendPanel {...base} preselect={5} onSend={onSend} />)
    fireEvent.click(screen.getByRole('button', { name: /^Send to/ }))
    expect(onSend).toHaveBeenCalledWith(1)
  })

  it('an agent checked for the person after Send armed arms Send again: no click meant for nothing sends to it', () => {
    const onSend = vi.fn()
    const { rerender } = render(<SendPanel {...base} targets={[t(3, 'openapi types', 'exited')]} onSend={onSend} />)
    act(() => vi.advanceTimersByTime(3000))
    rerender(<SendPanel {...base} targets={[t(3, 'openapi types', 'exited'), t(1, 'webhooks', 'busy')]} onSend={onSend} />)
    const send = screen.getByRole('button', { name: 'Send to webhooks' })
    expect(send.getAttribute('aria-disabled')).toBe('true')
    fireEvent.click(send)
    expect(onSend).not.toHaveBeenCalled()
    act(() => vi.advanceTimersByTime(1000))
    fireEvent.click(send)
    expect(onSend).toHaveBeenCalledWith(1)
  })
})

describe('the popover', () => {
  it('is a dialog shown as a manual popover, so a click elsewhere never closes it', () => {
    const shown: HTMLElement[] = []
    const was = HTMLElement.prototype.showPopover
    HTMLElement.prototype.showPopover = function (this: HTMLElement) {
      shown.push(this)
    }
    try {
      render(<SendPanel {...base} />)
    } finally {
      HTMLElement.prototype.showPopover = was
    }
    expect(shown.length).toBe(1)
    expect(shown[0]!.tagName).toBe('DIALOG')
    expect(shown[0]!.getAttribute('popover')).toBe('manual')
  })
})

describe('the focus', () => {
  it('stays where it was: a browser that focuses a shown dialog’s first control is undone', () => {
    const was = HTMLElement.prototype.showPopover
    // As Chromium does for a dialog shown as a popover: its first control takes the focus.
    HTMLElement.prototype.showPopover = function (this: HTMLElement) {
      this.setAttribute('open', '')
      this.querySelector<HTMLElement>('button')?.focus()
    }
    const terminal = document.body.appendChild(document.createElement('textarea'))
    terminal.focus()
    try {
      render(<SendPanel {...base} />)
      expect(document.activeElement).toBe(terminal)
    } finally {
      HTMLElement.prototype.showPopover = was
      terminal.remove()
    }
  })

  it('with nothing focused before, nothing in the popover is focused after', () => {
    const was = HTMLElement.prototype.showPopover
    HTMLElement.prototype.showPopover = function (this: HTMLElement) {
      this.setAttribute('open', '')
      this.querySelector<HTMLElement>('button')?.focus()
    }
    ;(document.activeElement as HTMLElement | null)?.blur()
    try {
      render(<SendPanel {...base} />)
      expect(document.activeElement?.closest('.sendpop') ?? null).toBeNull()
    } finally {
      HTMLElement.prototype.showPopover = was
    }
  })
})

describe('closing', () => {
  it('Esc and Cancel close it without sending', () => {
    const onClose = vi.fn()
    render(<SendPanel {...base} onClose={onClose} />)
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(onClose).toHaveBeenCalledTimes(2)
  })
})

const rows = () => screen.getAllByRole('radio').map((r) => r.closest('label')!.textContent!.replace(/\s+/g, ' ').trim())

describe('new tab rows', () => {
  const kinds = [
    { agent: 'claude', label: 'Claude Code', mark: 'C', models: [{ id: 'default', label: 'Default' }, { id: 'opus', label: 'Opus 5.5' }] },
    { agent: 'codex', label: 'Codex', mark: 'X', models: [{ id: 'default', label: 'Default' }] },
  ]

  it('come after the open agent tabs, one per agent kind', () => {
    render(<SendPanel {...base} targets={targets.slice(0, 2)} kinds={kinds} />)
    expect(rows()).toEqual([
      expect.stringContaining('webhooks'),
      expect.stringContaining('rate limiter'),
      expect.stringContaining('New Claude Code tab'),
      expect.stringContaining('New Codex tab'),
    ])
  })

  it('one heading per group: the list’s own name is for screen readers only', () => {
    const { container } = render(<SendPanel {...base} targets={targets.slice(0, 2)} kinds={kinds} />)
    expect(screen.getByRole('group', { name: 'To an agent in harbor-api' })).toBeTruthy()
    expect(container.querySelector('legend')!.classList.contains('al-sr')).toBe(true)
    expect([...container.querySelectorAll('.sp-cap')].map((c) => c.textContent)).toEqual(['Open in harbor-api', 'Or a new tab'])
  })

  it('two tabs of one name are told apart by a number, in the order they opened; other rows have none', () => {
    const two = [t(7, 'Codex', 'waiting'), t(4, 'Codex', 'waiting'), t(5, 'webhooks', 'waiting')]
    render(<SendPanel {...base} targets={two} kinds={kinds} />)
    expect(rows().slice(0, 3)).toEqual([expect.stringMatching(/Codex 2 Opus/), expect.stringMatching(/Codex 1 Opus/), expect.not.stringMatching(/webhooks \d/)])
    expect(screen.getByRole('radio', { name: /Codex 1/ })).toBeTruthy()
    fireEvent.click(screen.getByRole('radio', { name: /Codex 2/ }))
    expect(screen.getByRole('button', { name: 'Send to Codex 2' })).toBeTruthy()
  })

  it('with a tab as the view’s default, that tab is checked with its chip', () => {
    render(<SendPanel {...base} targets={targets.slice(0, 2)} kinds={kinds} preselect={2} dflt={{ terminal: 2 }} />)
    const r = screen.getByRole('radio', { name: /rate limiter/ }) as HTMLInputElement
    expect(r.checked).toBe(true)
    expect(r.closest('label')!.textContent).toContain('this view’s tab')
  })

  it('with a new tab as the default, the new tab rows come first and that row is checked with its chip and model', () => {
    render(<SendPanel {...base} targets={targets.slice(0, 2)} kinds={kinds} dflt={{ newTab: { agent: 'claude', model: 'opus' } }} />)
    expect(rows()[0]).toContain('New Claude Code tab')
    expect(rows()[1]).toContain('New Codex tab')
    const r = screen.getByRole('radio', { name: /New Claude Code tab/ }) as HTMLInputElement
    expect(r.checked).toBe(true)
    expect(r.closest('label')!.textContent).toContain('default')
    expect((screen.getByRole('combobox', { name: 'Claude Code model' }) as HTMLSelectElement).value).toBe('opus')
    expect(screen.queryByRole('combobox', { name: 'Codex model' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Send to a new Claude Code tab' })).toBeTruthy()
  })

  it('sends to a new tab with the model chosen, the default model passing none', () => {
    const onSendNew = vi.fn()
    render(<SendPanel {...base} targets={[]} kinds={kinds} onSendNew={onSendNew} />)
    fireEvent.click(screen.getByRole('radio', { name: /New Claude Code tab/ }))
    const sel = screen.getByRole('combobox', { name: 'Claude Code model' }) as HTMLSelectElement
    expect(sel.options[0]!.textContent).toBe('Default model')
    act(() => vi.advanceTimersByTime(1000))
    fireEvent.click(screen.getByRole('button', { name: 'Send to a new Claude Code tab' }))
    expect(onSendNew).toHaveBeenLastCalledWith({ agent: 'claude' })
    fireEvent.change(sel, { target: { value: 'opus' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send to a new Claude Code tab' }))
    expect(onSendNew).toHaveBeenLastCalledWith({ agent: 'claude', model: 'opus' })
  })

  it('no agent tab open here: it says so, and offers only new tabs, under their own heading', () => {
    render(<SendPanel {...base} targets={[]} kinds={kinds} />)
    expect(screen.getByText(`New tab in ${base.project}`)).toBeTruthy()
    expect(screen.queryByText('Or a new tab')).toBeNull()
    expect(screen.getByText(/No agent tab is open in harbor-api: start one with a new tab\./)).toBeTruthy()
    expect(screen.queryByText(/No agent here can take it now/)).toBeNull()
  })

  it('with nothing chosen for the person, no row is checked and Send waits for a pick', () => {
    const onSend = vi.fn()
    render(<SendPanel {...base} targets={targets.slice(0, 2)} kinds={kinds} none onSend={onSend} />)
    expect(screen.getAllByRole('radio').some((r) => (r as HTMLInputElement).checked)).toBe(false)
    act(() => vi.advanceTimersByTime(1000))
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    expect(onSend).not.toHaveBeenCalled()
  })

  it('the person’s pick of another row sends there and never to the row checked for them', () => {
    const onSend = vi.fn()
    const onSendNew = vi.fn()
    render(<SendPanel {...base} targets={targets.slice(0, 2)} kinds={kinds} dflt={{ newTab: { agent: 'claude' } }} onSend={onSend} onSendNew={onSendNew} />)
    act(() => vi.advanceTimersByTime(1000))
    fireEvent.click(screen.getByRole('radio', { name: /rate limiter/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Send to rate limiter' }))
    expect(onSend).toHaveBeenCalledWith(2)
    expect(onSendNew).not.toHaveBeenCalled()
  })

  it('when the picked tab can no longer take it, nothing moves to a new tab row on its own', () => {
    const onSend = vi.fn()
    const onSendNew = vi.fn()
    const { rerender } = render(<SendPanel {...base} targets={targets.slice(0, 2)} kinds={kinds} onSend={onSend} onSendNew={onSendNew} />)
    act(() => vi.advanceTimersByTime(1000))
    rerender(<SendPanel {...base} targets={[t(1, 'webhooks', 'exited'), t(2, 'rate limiter', 'exited')]} kinds={kinds} onSend={onSend} onSendNew={onSendNew} />)
    expect(screen.getAllByRole('radio').some((r) => (r as HTMLInputElement).checked)).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    expect(onSend).not.toHaveBeenCalled()
    expect(onSendNew).not.toHaveBeenCalled()
  })

  it('with no agent tab open, the new tab rows are still offered', () => {
    render(<SendPanel {...base} targets={[]} kinds={kinds} />)
    expect(screen.getByRole('radio', { name: /New Codex tab/ })).toBeTruthy()
  })
})

describe('a new tab row checked for the person', () => {
  it('arms after a second: a click or a model change before then sends nothing', () => {
    const onSendNew = vi.fn()
    const kinds = [{ agent: 'claude', label: 'Claude Code', mark: 'C', models: [{ id: 'default', label: 'Default' }, { id: 'opus', label: 'Opus 5.5' }] }]
    render(<SendPanel {...base} targets={[]} kinds={kinds} dflt={{ newTab: { agent: 'claude' } }} onSendNew={onSendNew} />)
    const send = screen.getByRole('button', { name: 'Send to a new Claude Code tab' })
    fireEvent.click(send)
    fireEvent.change(screen.getByRole('combobox', { name: 'Claude Code model' }), { target: { value: 'opus' } })
    expect(onSendNew).not.toHaveBeenCalled()
    act(() => vi.advanceTimersByTime(1000))
    fireEvent.click(send)
    expect(onSendNew).toHaveBeenCalledWith({ agent: 'claude', model: 'opus' })
  })
})
