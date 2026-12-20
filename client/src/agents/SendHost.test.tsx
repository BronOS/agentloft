import type { TabAgent, TabInfo } from '@agentloft/sdk/protocol.gen.ts'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { useContext } from 'react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { tab } from '../../test/app.tsx'
import { App, type AppContext } from '../context.ts'
import { fromSnapshot } from '../session/model.ts'
import { ProtocolError } from '@agentloft/sdk/client.ts'
import { keepEarly, SendHost, SendToAgent } from './SendHost.tsx'

afterEach(cleanup)
beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())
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

function rig(answers: Record<string, unknown> = {}, tabs: TabInfo[] = TABS) {
  const calls: { method: string; params: unknown }[] = []
  const handlers = new Map<string, (d: unknown) => void>()
  const client = { on: (topic: string, h: (d: unknown) => void) => (handlers.set(topic, h), () => handlers.delete(topic)) }
  const session = {
    client,
    onClient: () => () => {},
    call: (method: string, params: unknown) => {
      calls.push({ method, params })
      const a = answers[method]
      return a instanceof Error ? Promise.reject(a) : Promise.resolve(a ?? {})
    },
  }
  const model = fromSnapshot({ seq: 0, me: 'owner', projects: [project], tabs, layouts: [], settings: null, access: null, recent: null, plugins: null, views: [], actions: null } as never)
  const value = { session, model, look: { theme: 'hearth', scheme: 'light' }, guest: false } as unknown as AppContext
  let ask: ((placement: number, plugin: string, a: { text?: string; to?: number }) => Promise<unknown>) | null = null
  function Grab() {
    ask = useContext(SendToAgent)
    return null
  }
  render(
    <App.Provider value={value}>
      <SendHost project={project} tabs={tabs}>
        <Grab />
      </SendHost>
    </App.Provider>,
  )
  const emit = (topic: string, d: unknown) => act(() => handlers.get(topic)?.(d))
  return { calls, emit, handlers, ask: (p: number, a: { text?: string; to?: number }) => ask!(p, 'Mail', a) }
}
const flush = () => act(async () => {})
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
