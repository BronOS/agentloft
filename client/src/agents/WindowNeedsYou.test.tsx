import type { TabAgent, TabInfo } from '@agentloft/sdk/protocol.gen.ts'
import { act, cleanup } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { renderInApp, tab } from '../../test/app.tsx'
import { useApp } from '../context.ts'
import { WindowNeedsYou } from './WindowNeedsYou.tsx'

afterEach(cleanup)
beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

const agent = (status: TabAgent['status']): TabAgent => ({ agent: 'claude', label: 'Claude Code', mark: 'C', status, isolated: false, queued: 0, freshOffer: false })
const t = (n: number, title: string, status: TabAgent['status']): TabInfo => tab(n, title, { kind: 'agent', agent: agent(status) })
/** The project the window shows; a test switches it, then sends a model so the window draws again. */
let shown = 'p1'
beforeEach(() => void (shown = 'p1'))
/** The window as Main draws it: its project's tabs from the model. */
function Win() {
  const { model } = useApp()
  return <WindowNeedsYou project={shown} tabs={model.tabs[shown] ?? []} />
}
const withTabs = (tabs: TabInfo[]) => (m: Parameters<Parameters<ReturnType<typeof renderInApp>['update']>[0]>[0]) => ({ ...m, tabs: { p1: tabs } })
const region = () => document.querySelector('[aria-live="polite"].al-sr')

describe('the window’s needs-you announcement', () => {
  it('says an agent tab of this window’s project that comes to need the person', () => {
    const r = renderInApp(<Win />, { live: true, tabs: [t(1, 'webhooks', 'busy'), tab(2, 'zsh')] })
    r.update(withTabs([t(1, 'webhooks', 'needsYou'), tab(2, 'zsh')]))
    act(() => vi.advanceTimersByTime(1600))
    expect(region()!.textContent).toBe('webhooks needs you')
  })

  it('learns the tabs again on a new connection: what needed the person before is not news', () => {
    const r = renderInApp(<Win />, { live: true, tabs: [t(1, 'webhooks', 'needsYou')] })
    act(() => r.setClient(null))
    act(() => r.setClient('new'))
    r.update(withTabs([]))
    r.update(withTabs([t(1, 'webhooks', 'needsYou')]))
    act(() => vi.advanceTimersByTime(3000))
    expect(region()!.textContent).toBe('')
  })

  it('learns the tabs again when the window goes to another project: what needs the person there is not news', () => {
    const other = (n: number, title: string, status: TabAgent['status']): TabInfo => ({ ...t(n, title, status), project: 'p2' })
    const r = renderInApp(<Win />, { live: true, tabs: [t(1, 'webhooks', 'busy'), other(5, 'parser', 'needsYou'), other(6, 'lexer', 'busy')] })
    shown = 'p2'
    r.update((m) => ({ ...m }))
    act(() => vi.advanceTimersByTime(3000))
    expect(region()!.textContent).toBe('')
    // A change there afterwards is news.
    r.update((m) => ({ ...m, tabs: { ...m.tabs, p2: [other(5, 'parser', 'needsYou'), other(6, 'lexer', 'needsYou')] } }))
    act(() => vi.advanceTimersByTime(1600))
    expect(region()!.textContent).toBe('lexer needs you')
  })

  it('is never there for a guest', () => {
    renderInApp(<WindowNeedsYou project="p1" tabs={[t(1, 'webhooks', 'needsYou')]} />, { guest: true, live: true })
    expect(region()).toBeNull()
  })
})
