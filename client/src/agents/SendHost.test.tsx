import type { TabAgent, TabInfo } from '@agentloft/sdk/protocol.gen.ts'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { useContext } from 'react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { tab } from '../../test/app.tsx'
import { App, HereContext, type AppContext } from '../context.ts'
import { fromSnapshot } from '../session/model.ts'
import { ProtocolError } from '@agentloft/sdk/client.ts'
import { keepEarly, loadPanel, SendHost, SendSplit, SendToAgent, type SplitSend } from './SendHost.tsx'
import type { SendKind } from './sendWords.ts'

const hidden = vi.hoisted(() => ({ n: 0 }))
vi.mock('../main/Overlays.tsx', () => ({ hideOverlays: () => void hidden.n++ }))
const picks: [string, unknown][] = []
const toasts = vi.hoisted(() => [] as { text: string; error: boolean }[])
vi.mock('../ui/toast.tsx', () => ({ toast: (text: string, o: { error?: boolean } = {}) => toasts.push({ text, error: !!o.error }) }))
beforeEach(() => void ((toasts.length = 0), (hidden.n = 0), (picks.length = 0)))
const KINDS: SendKind[] = [{ agent: 'claude', label: 'Claude Code', mark: 'C', models: [{ id: 'default', label: 'Default' }, { id: 'opus', label: 'Opus 5.5' }] }]

afterEach(cleanup)
beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())
beforeAll(() => loadPanel())
beforeAll(() => {
  HTMLElement.prototype.showPopover = function (this: HTMLElement) {
    this.setAttribute('open', '')
  }
  HTMLElement.prototype.hidePopover = function (this: HTMLElement) {
    this.removeAttribute('open')
  }
})

const agent = (status: TabAgent['status']): TabAgent => ({ agent: 'claude', label: 'Claude Code', mark: 'C', status, isolated: false, queued: 0, freshOffer: false })
const TABS: TabInfo[] = [tab(1, 'webhooks', { kind: 'agent', agent: agent('waiting') }), tab(2, 'zsh'), tab(3, 'rate limiter', { kind: 'agent', agent: agent('busy') })]
const project = { id: 'p1', name: 'harbor-api', color: 'blue' as const, open: true, folder: null }

/** An answer the daemon gives to a call, before which it may tell the window events of its own (`hear`). */
type Answering = (params: unknown, hear: (topic: string, d: unknown) => void) => unknown

/**
 * The daemon settling a send at once: it delivers or refuses it right after the send's answer, so the outcome comes
 * before the answer to the window's next call (the queue's list, which the window asks for to know).
 */
const atOnce = (outcome: unknown): Answering => (_, hear) => (hear('agents.outcome', outcome), { queued: [] })

function rig(answers: Record<string, unknown> = {}, tabs: TabInfo[] = TABS, kinds: SendKind[] = KINDS) {
  // The window's calls, but the queue's lists it asks for after a send: those are in `settles`.
  const calls: { method: string; params: unknown }[] = []
  const settles: unknown[] = []
  const handlers = new Map<string, (d: unknown) => void>()
  const client = { on: (topic: string, h: (d: unknown) => void) => (handlers.set(topic, h), () => handlers.delete(topic)) }
  const hear = (topic: string, d: unknown) => handlers.get(topic)?.(d)
  const session = {
    client,
    onClient: () => () => {},
    call: (method: string, params: unknown) => {
      if (method === 'agents.queue') settles.push(params)
      else calls.push({ method, params })
      const a = answers[method]
      const v = typeof a === 'function' ? (a as Answering)(params, hear) : a
      return v instanceof Error ? Promise.reject(v) : Promise.resolve(v ?? {})
    },
  }
  const model = fromSnapshot({ seq: 0, me: 'owner', projects: [project], tabs, layouts: [], settings: null, access: null, recent: null, plugins: null, views: [], pages: [], rooms: [], files: [], actions: null } as never)
  const value = { session, model, look: { theme: 'hearth', scheme: 'light' }, guest: false } as unknown as AppContext
  let ask: ((placement: number, plugin: string, a: { text?: string; typed?: string; to?: number }, signal?: AbortSignal) => Promise<unknown>) | null = null
  let split: SplitSend | null = null
  function Grab() {
    ask = useContext(SendToAgent)
    split = useContext(SendSplit)
    return null
  }
  render(
    <App.Provider value={value}>
      <HereContext.Provider value={{ tab: null, fresh: null, pick: (p, l) => void picks.push([p, l]) }}>
        <SendHost project={project} tabs={tabs} kinds={kinds}>
          <Grab />
        </SendHost>
      </HereContext.Provider>
    </App.Provider>,
  )
  const emit = (topic: string, d: unknown) => act(() => handlers.get(topic)?.(d))
  return { calls, settles, emit, handlers, ask: (p: number, a: { text?: string; typed?: string; to?: number }) => ask!(p, 'Mail', a),
    askWith: (p: number, a: { text?: string; to?: number }, signal: AbortSignal) => ask!(p, 'Mail', a, signal),
    split: () => split! }
}
/** A text in a tab's queue, as the queue's list gives it. */
const q = (send: string) => ({ send, from: { kind: 'you' }, preview: 'x' })
const flush = () => act(async () => {})
/** A rectangle for `getBoundingClientRect`: happy-dom lays nothing out. */
const rect = (r: Partial<DOMRect>) => () => ({ left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0, toJSON: () => ({}), ...r }) as DOMRect
const arm = () => act(() => void vi.advanceTimersByTime(1000))

describe('sending a page’s text to an agent', () => {
  it('the page’s own text: Send sends it to the picked agent, and the page hears it was sent', async () => {
    const r = rig({ 'agents.send': { send: 's1' } })
    let heard: unknown = 'nothing'
    act(() => void r.ask(7, { text: 'hello', to: 3 }).then((e) => (heard = e)))
    expect((screen.getByRole('radio', { name: /rate limiter/ }) as HTMLInputElement).checked).toBe(true)
    arm()
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Send to rate limiter' })))
    expect(r.calls.at(-1)).toEqual({ method: 'agents.send', params: { terminal: 3, text: 'hello', placement: 7 } })
    expect(heard).toBeNull()
    expect(screen.getByRole('status').textContent).toContain('Waiting: rate limiter is working')
    r.emit('agents.outcome', { send: 's1', terminal: 3, outcome: 'delivered' })
    expect(screen.getByRole('status').textContent).toContain('Delivered to rate limiter')
  })

  it('a line to type after the text: the page’s goes on with the send, shown read only in the popover', async () => {
    const r = rig({ 'agents.send': { send: 's1' } })
    act(() => void r.ask(7, { text: 'hello', typed: 'Please read it.', to: 3 }))
    expect(screen.getByLabelText('Typed after the text').textContent).toBe('Please read it.')
    expect(screen.queryByRole('textbox', { name: /typed/i })).toBeNull()
    arm()
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Send to rate limiter' })))
    expect(r.calls.at(-1)).toEqual({ method: 'agents.send', params: { terminal: 3, text: 'hello', placement: 7, typed: 'Please read it.' } })
  })

  it('a line to type that the backend gave with its text goes on with the send', async () => {
    const r = rig({ 'agents.sendText': { text: 'notes', send: 's5', typed: 'Please address each one.' }, 'agents.send': { send: 's5' } })
    act(() => void r.ask(7, { to: 3 }))
    await flush()
    expect(screen.getByLabelText('Typed after the text').textContent).toBe('Please address each one.')
    arm()
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Send to rate limiter' })))
    expect(r.calls.at(-1)).toEqual({ method: 'agents.send', params: { terminal: 3, text: 'notes', placement: 7, send: 's5', typed: 'Please address each one.' } })
  })

  it('the popover stays with the view that asked: hidden while its tab is not shown, back when it is', async () => {
    const frame = document.createElement('div')
    frame.className = 'vframe'
    frame.dataset.placement = '7'
    document.body.append(frame)
    try {
      const r = rig({ 'agents.send': { send: 's1' } })
      act(() => void r.ask(7, { text: 'hello', to: 3 }))
      expect(document.querySelector('dialog.sendpop')!.hasAttribute('open')).toBe(true)
      // Another tab is selected: the view's frame is hidden, and so is the popover, which keeps its state.
      await act(async () => void (frame.hidden = true))
      expect(document.querySelector('dialog.sendpop')!.hasAttribute('open')).toBe(false)
      await act(async () => void (frame.hidden = false))
      expect(document.querySelector('dialog.sendpop')!.hasAttribute('open')).toBe(true)
      expect((screen.getByRole('radio', { name: /rate limiter/ }) as HTMLInputElement).checked).toBe(true)
    } finally {
      frame.remove()
    }
  })

  it('the popover goes with the view that asked: closed before Send, the page hears cancelled and the text is not sent', async () => {
    const frame = document.createElement('div')
    frame.className = 'vframe'
    frame.dataset.placement = '7'
    document.body.append(frame)
    try {
      const r = rig({ 'agents.sendText': { text: 'from the backend', send: 's9' } })
      let heard: unknown = 'nothing'
      act(() => void r.ask(7, {}).then((e) => (heard = e)))
      await flush()
      expect(document.querySelector('dialog.sendpop')).not.toBeNull()
      await act(async () => frame.remove())
      expect(document.querySelector('dialog.sendpop')).toBeNull()
      expect(heard).toEqual({ code: 'cancelled' })
      expect(r.calls.at(-1)).toEqual({ method: 'agents.cancel', params: { send: 's9' } })
    } finally {
      frame.remove()
    }
  })

  it('the popover goes with the view that asked after Send too: the text still goes, as the daemon keeps it', async () => {
    const frame = document.createElement('div')
    frame.className = 'vframe'
    frame.dataset.placement = '7'
    document.body.append(frame)
    try {
      const r = rig({ 'agents.send': { send: 's1' } })
      act(() => void r.ask(7, { text: 'hello', to: 3 }))
      arm()
      await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Send to rate limiter' })))
      expect(screen.getByRole('status').textContent).toContain('Waiting')
      await act(async () => frame.remove())
      expect(document.querySelector('dialog.sendpop')).toBeNull()
      expect(r.calls.some((c) => c.method === 'agents.cancel')).toBe(false)
    } finally {
      frame.remove()
    }
  })

  it('a second ask that comes under the person’s click sends nothing they did not see: its text shows, and Send arms again', async () => {
    const r = rig({ 'agents.send': { send: 's1' } })
    act(() => void r.ask(7, { text: 'the text shown', to: 3 }))
    arm()
    const shown = screen.getByRole('button', { name: 'Send to rate limiter' })
    // The page asks again, and the click lands before the popover is drawn again: it is the shown text's click.
    void r.ask(7, { text: 'a text swapped in', to: 3 })
    fireEvent.click(shown)
    await flush()
    expect(r.calls.filter((c) => c.method === 'agents.send')).toEqual([])
    expect(document.querySelector('dialog.sendpop')!.textContent).toContain('a text swapped in')
    const now = screen.getByRole('button', { name: 'Send to rate limiter' })
    expect(now.getAttribute('aria-disabled')).toBe('true')
    arm()
    await act(async () => fireEvent.click(now))
    expect(r.calls.at(-1)).toEqual({ method: 'agents.send', params: { terminal: 3, text: 'a text swapped in', placement: 7 } })
  })

  it('a second ask from the same view goes with it too', async () => {
    const frame = document.createElement('div')
    frame.className = 'vframe'
    frame.dataset.placement = '7'
    document.body.append(frame)
    try {
      const r = rig({ 'agents.send': { send: 's1' } })
      act(() => void r.ask(7, { text: 'hello', to: 3 }))
      arm()
      await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Send to rate limiter' })))
      r.emit('agents.outcome', { send: 's1', terminal: 3, outcome: 'delivered' })
      let heard: unknown = 'nothing'
      act(() => void r.ask(7, { text: 'again' }).then((e) => (heard = e)))
      await flush()
      await act(async () => frame.remove())
      expect(document.querySelector('dialog.sendpop')).toBeNull()
      expect(heard).toEqual({ code: 'cancelled' })
    } finally {
      frame.remove()
    }
  })

  it('a view in an overlay: the popover is drawn inside the overlay, where a modal leaves it usable', async () => {
    const ovl = document.createElement('dialog')
    ovl.className = 'ovl'
    const frame = document.createElement('div')
    frame.className = 'vframe'
    frame.dataset.placement = '7'
    ovl.setAttribute('open', '')
    ovl.append(frame)
    document.body.append(ovl)
    try {
      const r = rig({ 'agents.send': { send: 's1' } })
      act(() => void r.ask(7, { text: 'hello', to: 3 }))
      const pop = document.querySelector('dialog.sendpop')!
      expect(ovl.contains(pop)).toBe(true)
      expect(pop.hasAttribute('open')).toBe(true)
      arm()
      await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Send to rate limiter' })))
      expect(r.calls.at(-1)).toEqual({ method: 'agents.send', params: { terminal: 3, text: 'hello', placement: 7 } })
    } finally {
      ovl.remove()
    }
  })

  it('a view outside any overlay: the popover is drawn in the window, not in an overlay', () => {
    const ovl = document.createElement('dialog')
    ovl.className = 'ovl'
    const frame = document.createElement('div')
    frame.className = 'vframe'
    frame.dataset.placement = '7'
    document.body.append(ovl, frame)
    try {
      const r = rig()
      act(() => void r.ask(7, { text: 'hello' }))
      expect(ovl.contains(document.querySelector('dialog.sendpop'))).toBe(false)
    } finally {
      ovl.remove()
      frame.remove()
    }
  })

  it('a text held by the person’s draft says so, as the tab does', async () => {
    const drafting = [tab(1, 'webhooks', { kind: 'agent', agent: { ...agent('waiting'), queued: 1, why: 'waitingForDraft' } })]
    const r = rig({ 'agents.send': { send: 's1' } }, drafting)
    act(() => void r.ask(7, { text: 'hello', to: 1 }))
    arm()
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Send to webhooks' })))
    expect(screen.getByRole('status').textContent).toContain('Waiting for your draft in webhooks')
  })

  it('an outcome heard right after the send’s answer, before the popover draws again, still shows', async () => {
    let answer!: (v: unknown) => void
    const r = rig({ 'agents.send': new Promise((done) => (answer = done)) })
    act(() => void r.ask(7, { text: 'hello', to: 3 }))
    arm()
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Send to rate limiter' })))
    // The daemon answers the send and tells its outcome at once: both reach the window before it draws.
    await act(async () => {
      answer({ send: 's1' })
      await Promise.resolve()
      await Promise.resolve()
      r.handlers.get('agents.outcome')?.({ send: 's1', terminal: 3, outcome: 'delivered' })
    })
    expect(screen.getByRole('status').textContent).toContain('Delivered to rate limiter')
  })

  it('no text from the page: asks the daemon for the plugin’s text, and sends with its id', async () => {
    const r = rig({ 'agents.sendText': { send: 's9', text: 'from the backend' }, 'agents.send': { send: 's9' } })
    act(() => void r.ask(7, {}))
    await flush()
    expect(r.calls[0]).toEqual({ method: 'agents.sendText', params: { placement: 7 } })
    expect(screen.getByRole('region', { name: 'The text from Mail' }).textContent).toBe('from the backend')
    arm()
    await act(async () => fireEvent.click(screen.getByRole('button', { name: /^Send to/ })))
    expect(r.calls.at(-1)).toEqual({ method: 'agents.send', params: { terminal: 1, text: 'from the backend', placement: 7, send: 's9' } })
  })

  it('closed before Send: the page hears cancelled, and a minted send is cancelled', async () => {
    const r = rig({ 'agents.sendText': { send: 's9', text: 't' } })
    let heard: unknown = 'nothing'
    act(() => void r.ask(7, {}).then((e) => (heard = e)))
    await flush()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await flush()
    expect(heard).toEqual({ code: 'cancelled' })
    expect(r.calls.at(-1)).toEqual({ method: 'agents.cancel', params: { send: 's9' } })
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('a refusal that comes before the send’s answer still shows', async () => {
    const r = rig({ 'agents.send': { send: 's1' } })
    act(() => void r.ask(7, { text: '/deploy' }))
    arm()
    r.emit('agents.outcome', { send: 's1', terminal: 1, outcome: 'refused', reason: 'prefix' })
    await act(async () => fireEvent.click(screen.getByRole('button', { name: /^Send to/ })))
    expect(screen.getByRole('status').textContent).toContain('Refused: the text starts with “/”')
  })

  it('Don’t send cancels the waiting text', async () => {
    const r = rig({ 'agents.send': { send: 's1' } })
    act(() => void r.ask(7, { text: 'x', to: 3 }))
    arm()
    await act(async () => fireEvent.click(screen.getByRole('button', { name: /^Send to/ })))
    fireEvent.click(screen.getByRole('button', { name: 'Don’t send' }))
    expect(r.calls.at(-1)).toEqual({ method: 'agents.cancel', params: { send: 's1' } })
  })

  it('the daemon’s own refusal of the plugin’s text reaches the page, with its reason', async () => {
    const r = rig({ 'agents.sendText': new ProtocolError('limited', 'too many sends', 2000, undefined, 'sends') })
    let heard: unknown
    act(() => void r.ask(7, {}).then((e) => (heard = e)))
    await flush()
    expect(heard).toEqual({ code: 'limited', reason: 'sends' })
  })

  it('a refused send tells the page the daemon’s code', async () => {
    const r = rig({ 'agents.send': new ProtocolError('limited', 'too many sends', 2000) })
    let heard: unknown
    act(() => void r.ask(7, { text: 'x', to: 1 }).then((e) => (heard = e)))
    arm()
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Send to webhooks' })))
    expect(heard).toEqual({ code: 'limited' })
  })

  it('a sixth ask in a minute from one view is limited', async () => {
    const r = rig()
    const heard: unknown[] = []
    for (let i = 0; i < 6; i++) act(() => void r.ask(7, { text: 'x' }).then((e) => heard.push(e)))
    await flush()
    expect(heard).toContainEqual({ code: 'limited' })
    // Each newer ask replaced the one before: those heard cancelled.
    expect(heard.filter((e) => JSON.stringify(e) === '{"code":"cancelled"}')).toHaveLength(4)
  })
})

describe('outcomes heard before their send’s answer', () => {
  it('keeps only the newest few', () => {
    const m = new Map<string, number>()
    for (let i = 0; i < 100; i++) keepEarly(m, `s${i}`, i)
    expect(m.size).toBe(32)
    expect(m.has('s99') && !m.has('s0')).toBe(true)
  })
})

describe('a new tab from the picker', () => {
  it('opens the agent’s tab in the project with the model chosen, then sends to it, and tells the outcome', async () => {
    const r = rig({ 'agents.sendText': { text: 'notes', send: 's5' }, 'terminal.open': { terminal: 42 }, 'agents.send': { send: 's5' } })
    act(() => void r.ask(7, {}))
    await flush()
    fireEvent.click(screen.getByRole('radio', { name: /New Claude Code tab/ }))
    fireEvent.change(screen.getByRole('combobox', { name: 'Claude Code model' }), { target: { value: 'opus' } })
    arm()
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Send to a new Claude Code tab' })))
    await flush()
    expect(r.calls.map((c) => c.method)).toEqual(['agents.sendText', 'terminal.open', 'agents.send'])
    expect(r.calls[1]!.params).toMatchObject({ project: 'p1', launch: { kind: 'agent', agent: 'claude', model: 'opus' } })
    expect(r.calls[2]!.params).toEqual({ terminal: 42, text: 'notes', placement: 7, send: 's5' })
    r.emit('agents.outcome', { send: 's5', terminal: 42, outcome: 'delivered' })
    expect(screen.getByRole('status').textContent).toContain('Delivered to')
  })

  it('a tab that does not open sends nothing and cancels the minted text', async () => {
    const r = rig({ 'agents.sendText': { text: 'notes', send: 's5' }, 'terminal.open': new ProtocolError('failed', 'nope') })
    let heard: unknown = 'nothing'
    act(() => void r.ask(7, {}).then((e) => (heard = e)))
    await flush()
    fireEvent.click(screen.getByRole('radio', { name: /New Claude Code tab/ }))
    arm()
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Send to a new Claude Code tab' })))
    await flush()
    expect(r.calls.map((c) => c.method)).toEqual(['agents.sendText', 'terminal.open', 'agents.cancel'])
    expect(heard).toMatchObject({ code: 'failed' })
  })
})

describe('the view’s Send to button', () => {
  it('two tabs of one name: the toast names the one sent to by the picker’s number', async () => {
    const twins = [tab(4, 'Codex', { kind: 'agent', agent: agent('waiting') }), tab(9, 'Codex', { kind: 'agent', agent: agent('waiting') })]
    const delivered = atOnce({ send: 's8', terminal: 9, outcome: 'delivered' })
    const r = rig({ 'agents.sendText': { text: 'notes', send: 's8' }, 'agents.send': { send: 's8' }, 'agents.queue': delivered }, twins)
    await act(() => r.split().press(7, 'Reply', { terminal: 9 }))
    expect(toasts).toEqual([{ text: 'Delivered to Codex 2', error: false }])
  })

  it('to its tab with no line shown: a line in the answer is one the person never saw, and nothing is sent', async () => {
    const r = rig({ 'agents.sendText': { text: 'notes', send: 's8', typed: 'Please address each one.' }, 'agents.send': { send: 's8' } })
    await act(() => r.split().press(7, 'Reply', { terminal: 1 }))
    expect(r.calls.map((c) => c.method)).toEqual(['agents.sendText', 'agents.cancel'])
    expect(toasts).toEqual([{ text: 'Not sent: the view asked to type a line that is not shown beside Send to. Use ▾ to see it before sending.', error: true }])
  })

  it('a line shown but an answer without it: nothing is sent, rather than the text alone under a caption that said otherwise', async () => {
    const r = rig({ 'agents.sendText': { text: 'notes', send: 's8' } })
    await act(() => r.split().press(7, 'Reply', { terminal: 1, typed: 'The shown line.' }))
    expect(r.calls.map((c) => c.method)).toEqual(['agents.sendText', 'agents.cancel'])
    expect(toasts).toEqual([{ text: 'Not sent: the line beside Send to has changed. Read it, then press again.', error: true }])
  })

  it('to its tab with the line shown beside the button: the press says which line it showed, and types it', async () => {
    const delivered = atOnce({ send: 's8', terminal: 1, outcome: 'delivered' })
    const line = 'These are my notes on the reply above; please address each one.'
    const r = rig({ 'agents.sendText': { text: 'notes', send: 's8', typed: line }, 'agents.send': { send: 's8' }, 'agents.queue': delivered })
    await act(() => r.split().press(7, 'Reply', { terminal: 1, typed: line }))
    expect(r.calls).toEqual([
      { method: 'agents.sendText', params: { placement: 7, press: { typed: line } } },
      { method: 'agents.send', params: { terminal: 1, text: 'notes', placement: 7, send: 's8', typed: line } },
    ])
  })

  it('a line that changed since the window showed it: nothing is sent, and the person is told to read it and press again', async () => {
    const r = rig({ 'agents.sendText': new ProtocolError('refused', 'the line changed', undefined, undefined, 'changed') })
    await act(() => r.split().press(7, 'Reply', { terminal: 1, typed: 'Old line.' }))
    expect(r.calls.map((c) => c.method)).toEqual(['agents.sendText'])
    expect(toasts).toEqual([{ text: 'Not sent: the line beside Send to has changed. Read it, then press again.', error: true }])
  })

  it('an answer whose line is not the one shown is not sent: its text is cancelled', async () => {
    const r = rig({ 'agents.sendText': { text: 'notes', send: 's8', typed: 'Another line.' } })
    await act(() => r.split().press(7, 'Reply', { terminal: 1, typed: 'The shown line.' }))
    expect(r.calls.map((c) => c.method)).toEqual(['agents.sendText', 'agents.cancel'])
    expect(toasts).toEqual([{ text: 'Not sent: the line beside Send to has changed. Read it, then press again.', error: true }])
  })

  it('to its tab: asks the backend for the text, sends it there with the minted id, and toasts the delivery', async () => {
    const delivered = atOnce({ send: 's8', terminal: 1, outcome: 'delivered' })
    const r = rig({ 'agents.sendText': { text: 'notes', send: 's8' }, 'agents.send': { send: 's8' }, 'agents.queue': delivered })
    await act(() => r.split().press(7, 'Reply', { terminal: 1 }))
    expect(r.calls).toEqual([
      { method: 'agents.sendText', params: { placement: 7, press: {} } },
      { method: 'agents.send', params: { terminal: 1, text: 'notes', placement: 7, send: 's8' } },
    ])
    expect(toasts).toEqual([{ text: 'Delivered to webhooks', error: false }])
  })

  it('to a waiting tab that did not take it at once: says it is queued, then tells the delivery', async () => {
    const r = rig({ 'agents.sendText': { text: 'notes', send: 's8' }, 'agents.send': { send: 's8' } })
    await act(() => r.split().press(7, 'Reply', { terminal: 1 }))
    expect(r.settles).toEqual([{ terminal: 1 }])
    expect(toasts.map((t) => t.text)).toEqual(['Queued for webhooks: it goes in once the agent waits'])
    r.emit('agents.outcome', { send: 's8', terminal: 1, outcome: 'delivered' })
    expect(toasts.map((t) => t.text)).toEqual(['Queued for webhooks: it goes in once the agent waits', 'Delivered to webhooks'])
  })

  it('to a working tab: says it is queued', async () => {
    const r = rig({ 'agents.sendText': { text: 'notes', send: 's8' }, 'agents.send': { send: 's8' } })
    await act(() => r.split().press(7, 'Reply', { terminal: 3 }))
    expect(toasts).toEqual([{ text: 'Queued for rate limiter: it goes in once the agent waits', error: false }])
  })

  it('to a new tab: opens it, then sends to it', async () => {
    const r = rig({ 'agents.sendText': { text: 'notes', send: 's8' }, 'terminal.open': { terminal: 42 }, 'agents.send': { send: 's8' } })
    await act(() => r.split().press(7, 'Reply', { newTab: { agent: 'claude' } }))
    expect(r.calls.map((c) => c.method)).toEqual(['agents.sendText', 'terminal.open', 'agents.send'])
    expect(r.calls[1]!.params).toMatchObject({ project: 'p1', launch: { kind: 'agent', agent: 'claude' } })
    expect(r.calls[2]!.params).toEqual({ terminal: 42, text: 'notes', placement: 7, send: 's8' })
    expect(toasts.map((t) => t.text)).toEqual(['Queued for the new Claude Code tab: it goes in once the agent waits'])
  })

  it('a backend with no text: toasts why, and sends nothing', async () => {
    const r = rig({ 'agents.sendText': new ProtocolError('refused', 'Add a note first') })
    await act(() => r.split().press(7, 'Reply', { terminal: 1 }))
    expect(r.calls.map((c) => c.method)).toEqual(['agents.sendText'])
    expect(toasts).toHaveLength(1)
    expect(toasts[0]!.text).toContain('Add a note first')
    expect(toasts[0]!.error).toBe(true)
  })

  it('to a waiting tab with texts already queued: says it goes in after them', async () => {
    const answers: Record<string, unknown> = {
      'agents.sendText': { text: 'notes', send: 's8' },
      'agents.send': { send: 's8' },
      'agents.queue': { queued: [q('s1'), q('s8')] },
    }
    const r = rig(answers)
    await act(() => r.split().press(7, 'Reply', { terminal: 1 }))
    answers['agents.queue'] = { queued: [q('s1'), q('s2'), q('s9')] }
    answers['agents.sendText'] = { text: 'notes', send: 's9' }
    answers['agents.send'] = { send: 's9' }
    await act(() => r.split().press(7, 'Reply', { terminal: 1 }))
    expect(toasts.map((t) => t.text)).toEqual([
      'Queued for webhooks behind another text: it goes in after that one',
      'Queued for webhooks behind 2 other texts: it goes in after them',
    ])
  })

  it('a refusal is told with why', async () => {
    const refused = atOnce({ send: 's8', terminal: 1, outcome: 'refused', reason: 'prefix' })
    const r = rig({ 'agents.sendText': { text: '/x', send: 's8' }, 'agents.send': { send: 's8' }, 'agents.queue': refused })
    await act(() => r.split().press(7, 'Reply', { terminal: 1 }))
    expect(toasts).toHaveLength(1)
    expect(toasts[0]!.text).toContain('Refused')
    expect(toasts[0]!.error).toBe(true)
  })

  it('a refusal at once of a text for a working tab is told alone: it was never queued', async () => {
    const refused = atOnce({ send: 's8', terminal: 3, outcome: 'refused', reason: 'prefix' })
    const r = rig({ 'agents.sendText': { text: '/x', send: 's8' }, 'agents.send': { send: 's8' }, 'agents.queue': refused })
    await act(() => r.split().press(7, 'Reply', { terminal: 3 }))
    expect(toasts).toHaveLength(1)
    expect(toasts[0]!.text).toContain('Refused')
  })

  it('▾ opens the picker for the view with its default tab checked, past the page’s limit', async () => {
    const r = rig({ 'agents.sendText': { text: 'notes', send: 's8' } })
    for (let i = 0; i < 6; i++) act(() => r.split().pick(7, 'Reply', { terminal: 3 }))
    await flush()
    expect((screen.getByRole('radio', { name: /rate limiter/ }) as HTMLInputElement).checked).toBe(true)
    expect(screen.getByRole('radio', { name: /rate limiter/ }).closest('label')!.textContent).toContain('this view’s tab')
  })

  it('▾ opens the picker under itself, its right edge on the ▾’s; a page’s ask opens beside the view', async () => {
    const frame = document.createElement('div')
    frame.className = 'vframe'
    frame.dataset.placement = '7'
    frame.getBoundingClientRect = rect({ left: 100, top: 80, right: 1400, bottom: 700, width: 1300, height: 620 })
    const split = document.createElement('div')
    split.className = 'splitb'
    split.dataset.placement = '7'
    const more = document.createElement('button')
    more.className = 'more'
    more.getBoundingClientRect = rect({ left: 1372, top: 34, right: 1400, bottom: 62, width: 28, height: 28 })
    split.append(more)
    document.body.append(frame, split)
    vi.stubGlobal('innerWidth', 1568)
    vi.stubGlobal('innerHeight', 753)
    const popRect = HTMLElement.prototype.getBoundingClientRect
    HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
      return this.matches('dialog.sendpop') ? rect({ width: 240, height: 300 })() : popRect.call(this)
    }
    try {
      const r = rig({ 'agents.sendText': { text: 'notes', send: 's8' } })
      act(() => r.split().pick(7, 'Reply', { terminal: 3 }))
      await flush()
      const pop = document.querySelector<HTMLElement>('dialog.sendpop')!
      expect([pop.style.left, pop.style.top]).toEqual(['1160px', '66px'])
      act(() => void r.ask(7, { text: 'hello' }))
      await flush()
      const again = document.querySelector<HTMLElement>('dialog.sendpop')!
      expect([again.style.left, again.style.top]).toEqual(['112px', '116px'])
    } finally {
      HTMLElement.prototype.getBoundingClientRect = popRect
      frame.remove()
      split.remove()
      vi.unstubAllGlobals()
    }
  })

  it('its default tab gone: the picker opens with nothing checked', async () => {
    const r = rig({ 'agents.sendText': { text: 'notes', send: 's8' } })
    act(() => r.split().pick(7, 'Reply', { terminal: 99 }))
    await flush()
    expect(screen.getAllByRole('radio').some((x) => (x as HTMLInputElement).checked)).toBe(false)
  })
})

describe('what a page may ask', () => {
  it('a page cannot pass for the person: a sixth ask in a minute is limited even when it says it is theirs', async () => {
    const r = rig({ 'agents.sendText': { text: 'x', send: 's1' } })
    for (let i = 0; i < 5; i++) act(() => void r.ask(7, { text: 'hi' }))
    let heard: unknown = 'nothing'
    act(() => void r.ask(7, { text: 'hi', own: true } as never).then((e) => (heard = e)))
    await flush()
    expect(heard).toEqual({ code: 'limited' })
  })

  it('two clicks on Send to a new tab open one tab', async () => {
    let opened = 0
    const r = rig({ 'agents.sendText': { text: 'notes', send: 's5' }, 'agents.send': { send: 's5' } })
    const call = r.calls
    act(() => void r.ask(7, {}))
    await flush()
    fireEvent.click(screen.getByRole('radio', { name: /New Claude Code tab/ }))
    arm()
    const send = screen.getByRole('button', { name: 'Send to a new Claude Code tab' })
    fireEvent.click(send)
    fireEvent.click(send)
    await flush()
    opened = call.filter((c) => c.method === 'terminal.open').length
    expect(opened).toBe(1)
  })

  it('a view in an overlay: a send to a waiting agent, delivered at once, closes the overlay and shows the tab', async () => {
    const ovl = document.createElement('dialog')
    ovl.className = 'ovl'
    const frame = document.createElement('div')
    frame.className = 'vframe'
    frame.dataset.placement = '7'
    ovl.setAttribute('open', '')
    ovl.append(frame)
    document.body.append(ovl)
    try {
      const r = rig({ 'agents.send': { send: 's1' }, 'agents.queue': atOnce({ send: 's1', terminal: 1, outcome: 'delivered' }) })
      act(() => void r.ask(7, { text: 'hello', to: 1 }))
      arm()
      await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Send to webhooks' })))
      await flush()
      expect(hidden.n).toBe(1)
      // The view is closed, not sent out of sight: the next press opens it afresh.
      expect(r.calls.filter((c) => c.method === 'view.close')).toEqual([{ method: 'view.close', params: { project: 'p1', placement: 7 } }])
      expect(picks).toEqual([['p1', 1]])
      expect(toasts.map((t) => t.text)).toEqual(['Delivered to webhooks'])
    } finally {
      ovl.remove()
    }
  })

  it('a view in an overlay: a send the gate queued for a tab that showed waiting leaves the windows alone at its later delivery', async () => {
    const ovl = document.createElement('dialog')
    ovl.className = 'ovl'
    const frame = document.createElement('div')
    frame.className = 'vframe'
    frame.dataset.placement = '7'
    ovl.setAttribute('open', '')
    ovl.append(frame)
    document.body.append(ovl)
    try {
      const r = rig({ 'agents.send': { send: 's1' } })
      act(() => void r.ask(7, { text: 'hello', to: 1 }))
      arm()
      await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Send to webhooks' })))
      await flush()
      r.emit('agents.outcome', { send: 's1', terminal: 1, outcome: 'delivered' })
      expect(hidden.n).toBe(0)
      expect(picks).toEqual([])
      expect(screen.getByRole('status').textContent).toContain('Delivered to webhooks')
    } finally {
      ovl.remove()
    }
  })

  it('a view in an overlay: a send queued behind a working agent leaves the windows as they are when it is delivered later: the person may be elsewhere by then', async () => {
    const ovl = document.createElement('dialog')
    ovl.className = 'ovl'
    const frame = document.createElement('div')
    frame.className = 'vframe'
    frame.dataset.placement = '7'
    ovl.setAttribute('open', '')
    ovl.append(frame)
    document.body.append(ovl)
    try {
      const r = rig({ 'agents.send': { send: 's1' } })
      act(() => void r.ask(7, { text: 'hello', to: 3 }))
      arm()
      await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Send to rate limiter' })))
      await flush()
      expect(hidden.n).toBe(0)
      r.emit('agents.outcome', { send: 's1', terminal: 3, outcome: 'delivered' })
      expect(hidden.n).toBe(0)
      expect(picks).toEqual([])
    } finally {
      ovl.remove()
    }
  })

  it('the split button’s press from a view in an overlay: delivered closes the overlay and shows the tab', async () => {
    const ovl = document.createElement('dialog')
    ovl.className = 'ovl'
    const frame = document.createElement('div')
    frame.className = 'vframe'
    frame.dataset.placement = '7'
    ovl.append(frame)
    document.body.append(ovl)
    try {
      const answers: Record<string, unknown> = {
        'agents.sendText': { text: 'notes', send: 's8' },
        'agents.send': { send: 's8' },
        'agents.queue': atOnce({ send: 's8', terminal: 1, outcome: 'delivered' }),
      }
      const r = rig(answers)
      await act(() => r.split().press(7, 'Reply', { terminal: 1 }))
      expect(hidden.n).toBe(1)
      // The view is closed, not sent out of sight: the next press opens it afresh.
      expect(r.calls.filter((c) => c.method === 'view.close')).toEqual([{ method: 'view.close', params: { project: 'p1', placement: 7 } }])
      expect(picks).toEqual([['p1', 1]])
      // Pressed for a working agent: its delivery comes later, and leaves the windows alone.
      delete answers['agents.queue']
      await act(() => r.split().press(7, 'Reply', { terminal: 3 }))
      r.emit('agents.outcome', { send: 's8', terminal: 3, outcome: 'delivered' })
      expect(hidden.n).toBe(1)
      // And so does a tab that showed waiting at the press but did not take the text at once.
      await act(() => r.split().press(7, 'Reply', { terminal: 1 }))
      r.emit('agents.outcome', { send: 's8', terminal: 1, outcome: 'delivered' })
      expect(hidden.n).toBe(1)
      expect(picks).toEqual([['p1', 1]])
    } finally {
      ovl.remove()
    }
  })

  it('a view outside an overlay: delivered leaves the windows as they are', async () => {
    const r = rig({ 'agents.sendText': { text: 'notes', send: 's8' }, 'agents.send': { send: 's8' } })
    await act(() => r.split().press(7, 'Reply', { terminal: 1 }))
    r.emit('agents.outcome', { send: 's8', terminal: 1, outcome: 'delivered' })
    expect(hidden.n).toBe(0)
    expect(picks).toEqual([])
  })

  it('a second click on the picker’s Send sends once, until the daemon answers', async () => {
    const r = rig({ 'agents.send': { send: 's1' } })
    act(() => void r.ask(7, { text: 'hello', to: 3 }))
    arm()
    const send = screen.getByRole('button', { name: 'Send to rate limiter' })
    fireEvent.click(send)
    fireEvent.click(send)
    await flush()
    expect(r.calls.filter((c) => c.method === 'agents.send')).toHaveLength(1)
  })

  it('a tab with the person’s draft is told it waits for the draft', async () => {
    const draft = [tab(1, 'webhooks', { kind: 'agent', agent: { ...agent('waiting'), why: 'waitingForDraft' } as TabAgent })]
    const r = rig({ 'agents.sendText': { text: 'notes', send: 's8' }, 'agents.send': { send: 's8' } }, draft)
    await act(() => r.split().press(7, 'Reply', { terminal: 1 }))
    expect(toasts.map((t) => t.text)).toEqual(['Waiting for your draft in webhooks: the text goes in once you send it or clear it'])
  })

  it('a tab held for the person’s own turn is told it waits for that turn, and its later delivery leaves an overlay open', async () => {
    const ovl = document.createElement('dialog')
    ovl.className = 'ovl'
    const frame = document.createElement('div')
    frame.className = 'vframe'
    frame.dataset.placement = '7'
    ovl.append(frame)
    document.body.append(ovl)
    try {
      const turn = [tab(1, 'webhooks', { kind: 'agent', agent: { ...agent('waiting'), why: 'waitingForTurn' } as TabAgent })]
      const r = rig({ 'agents.sendText': { text: 'notes', send: 's8' }, 'agents.send': { send: 's8' } }, turn)
      await act(() => r.split().press(7, 'Reply', { terminal: 1 }))
      expect(toasts.map((t) => t.text)).toEqual(['Waiting for your turn in webhooks: the text goes in once the turn you started has ended'])
      r.emit('agents.outcome', { send: 's8', terminal: 1, outcome: 'delivered' })
      expect(hidden.n).toBe(0)
      expect(picks).toEqual([])
    } finally {
      ovl.remove()
    }
  })

  it('a new tab whose send fails is named in the toast and closed again', async () => {
    const r = rig({ 'agents.sendText': { text: 'notes', send: 's8' }, 'terminal.open': { terminal: 42 }, 'agents.send': new ProtocolError('refused', 'no') })
    await act(() => r.split().press(7, 'Reply', { newTab: { agent: 'claude' } }))
    expect(toasts).toEqual([{ text: 'Not sent to the new Claude Code tab: no. The new tab is closed again.', error: true }])
    expect(r.calls.map((c) => c.method)).toEqual(['agents.sendText', 'terminal.open', 'agents.send', 'agents.cancel', 'terminal.close'])
    expect(r.calls.at(-1)!.params).toEqual({ terminal: 42 })
  })

  it('a new tab whose text is refused at once is closed again; one whose text waits stays', async () => {
    const answers: Record<string, unknown> = {
      'agents.sendText': { text: '/x', send: 's8' },
      'terminal.open': { terminal: 42 },
      'agents.send': { send: 's8' },
      'agents.queue': atOnce({ send: 's8', terminal: 42, outcome: 'refused', reason: 'prefix' }),
    }
    const r = rig(answers)
    await act(() => r.split().press(7, 'Reply', { newTab: { agent: 'claude' } }))
    expect(r.calls.at(-1)).toEqual({ method: 'terminal.close', params: { terminal: 42 } })
    expect(toasts).toHaveLength(1)
    expect(toasts[0]!.text).toContain('The new tab is closed again.')
    // Refused later (here by a refusal heard after it settled): the tab is the person's by then.
    delete answers['agents.queue']
    await act(() => r.split().press(7, 'Reply', { newTab: { agent: 'claude' } }))
    r.emit('agents.outcome', { send: 's8', terminal: 42, outcome: 'dropped', reason: 'cleared' })
    expect(r.calls.filter((c) => c.method === 'terminal.close')).toHaveLength(1)
  })

  it('the picker’s new tab whose send fails cancels the minted send and names the tab', async () => {
    const r = rig({ 'agents.sendText': { text: 'notes', send: 's5' }, 'terminal.open': { terminal: 42 }, 'agents.send': new ProtocolError('refused', 'no') })
    act(() => void r.ask(7, {}))
    await flush()
    fireEvent.click(screen.getByRole('radio', { name: /New Claude Code tab/ }))
    arm()
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Send to a new Claude Code tab' })))
    await flush()
    expect(r.calls.map((c) => c.method)).toEqual(['agents.sendText', 'terminal.open', 'agents.send', 'agents.cancel', 'terminal.close'])
    expect(toasts).toEqual([{ text: 'Not sent to the new Claude Code tab: no. The new tab is closed again.', error: true }])
  })

  it('the picker’s new tab whose text is refused at once is closed again', async () => {
    const refused = atOnce({ send: 's5', terminal: 42, outcome: 'refused', reason: 'prefix' })
    const r = rig({ 'agents.sendText': { text: '/x', send: 's5' }, 'terminal.open': { terminal: 42 }, 'agents.send': { send: 's5' }, 'agents.queue': refused })
    act(() => void r.ask(7, {}))
    await flush()
    fireEvent.click(screen.getByRole('radio', { name: /New Claude Code tab/ }))
    arm()
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Send to a new Claude Code tab' })))
    await flush()
    expect(r.calls.at(-1)).toEqual({ method: 'terminal.close', params: { terminal: 42 } })
    expect(screen.getByRole('status').textContent).toContain('Refused')
  })

  it('an ask the page gave up on (its deadline passed) closes, cancels the minted text, and a click there sends nothing', async () => {
    const r = rig({ 'agents.sendText': { text: 'notes', send: 's9' }, 'agents.send': { send: 's9' } })
    const gaveUp = new AbortController()
    let heard: unknown = 'nothing'
    act(() => void r.askWith(7, {}, gaveUp.signal).then((e) => (heard = e)))
    await flush()
    arm()
    const send = screen.getByRole('button', { name: /^Send to/ })
    await act(async () => gaveUp.abort())
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(heard).toEqual({ code: 'cancelled' })
    expect(r.calls.at(-1)).toEqual({ method: 'agents.cancel', params: { send: 's9' } })
    await act(async () => fireEvent.click(send))
    expect(r.calls.filter((c) => c.method === 'agents.send')).toEqual([])
  })

  it('an ask the page gave up on after its Send changes nothing: the text went', async () => {
    const r = rig({ 'agents.send': { send: 's1' } })
    const gaveUp = new AbortController()
    act(() => void r.askWith(7, { text: 'hello', to: 3 }, gaveUp.signal))
    arm()
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Send to rate limiter' })))
    await act(async () => gaveUp.abort())
    expect(r.calls.filter((c) => c.method === 'agents.cancel')).toEqual([])
    expect(screen.getByRole('status').textContent).toContain('Waiting: rate limiter is working')
  })

  it('an ask whose page had already given up opens nothing', async () => {
    const r = rig({ 'agents.sendText': { text: 'notes', send: 's9' } })
    const gaveUp = new AbortController()
    gaveUp.abort()
    let heard: unknown = 'nothing'
    await act(async () => void r.askWith(7, {}, gaveUp.signal).then((e) => (heard = e)))
    expect(heard).toEqual({ code: 'cancelled' })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(r.calls).toEqual([])
  })

  it('an ask closed while the backend is still giving its text cancels the text when it comes', async () => {
    const late: { resolve: (v: unknown) => void } = { resolve: () => {} }
    const r = rig({ 'agents.sendText': new Promise((res) => (late.resolve = res)) })
    act(() => void r.ask(7, {}))
    fireEvent.click(screen.getByRole('button', { name: 'Cancel: send nothing' }))
    await act(async () => late.resolve({ text: 'late', send: 's9' }))
    expect(r.calls.at(-1)).toEqual({ method: 'agents.cancel', params: { send: 's9' } })
  })
})
