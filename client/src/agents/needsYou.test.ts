import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NeedsYouWatch, sayNeeds } from './needsYou.ts'

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

const tab = (terminal: number, title: string, needs: boolean) => ({ terminal, title, needs })

describe('needs you, said once', () => {
  it('says a tab that comes to need the person, after a short pause', () => {
    const said: string[] = []
    const w = new NeedsYouWatch((s) => said.push(s))
    w.update([tab(1, 'webhooks', false)])
    w.update([tab(1, 'webhooks', true)])
    vi.advanceTimersByTime(1499)
    expect(said).toEqual([])
    vi.advanceTimersByTime(1)
    expect(said).toEqual(['webhooks needs you'])
  })

  it('says nothing for what already needed the person when the window opened', () => {
    const said: string[] = []
    const w = new NeedsYouWatch((s) => said.push(s))
    w.update([tab(1, 'webhooks', true)])
    vi.advanceTimersByTime(5000)
    expect(said).toEqual([])
  })

  it('gathers tabs that come close together into one sentence', () => {
    const said: string[] = []
    const w = new NeedsYouWatch((s) => said.push(s))
    w.update([tab(1, 'webhooks', false), tab(2, 'migrations', false)])
    w.update([tab(1, 'webhooks', true), tab(2, 'migrations', false)])
    vi.advanceTimersByTime(1000)
    w.update([tab(1, 'webhooks', true), tab(2, 'migrations', true)])
    vi.advanceTimersByTime(1500)
    expect(said).toEqual(['webhooks and migrations need you'])
  })

  it('drops a tab that stopped needing the person before it was said', () => {
    const said: string[] = []
    const w = new NeedsYouWatch((s) => said.push(s))
    w.update([tab(1, 'webhooks', false)])
    w.update([tab(1, 'webhooks', true)])
    w.update([tab(1, 'webhooks', false)])
    vi.advanceTimersByTime(3000)
    expect(said).toEqual([])
  })

  it('says it again the next time it comes to need the person', () => {
    const said: string[] = []
    const w = new NeedsYouWatch((s) => said.push(s))
    w.update([tab(1, 'webhooks', false)])
    w.update([tab(1, 'webhooks', true)])
    vi.advanceTimersByTime(1500)
    w.update([tab(1, 'webhooks', false)])
    w.update([tab(1, 'webhooks', true)])
    vi.advanceTimersByTime(1500)
    expect(said).toEqual(['webhooks needs you', 'webhooks needs you'])
  })

  it('stops when closed', () => {
    const said: string[] = []
    const w = new NeedsYouWatch((s) => said.push(s))
    w.update([tab(1, 'webhooks', false)])
    w.update([tab(1, 'webhooks', true)])
    w.close()
    vi.advanceTimersByTime(3000)
    expect(said).toEqual([])
  })

  it('learns the tabs again after a reconnect instead of saying them all again', () => {
    const said: string[] = []
    const w = new NeedsYouWatch((s) => said.push(s))
    w.update([tab(1, 'webhooks', false)])
    w.reset()
    w.update([])
    w.update([tab(1, 'webhooks', true)])
    vi.advanceTimersByTime(3000)
    expect(said).toEqual([])
  })

  it('names three or more with commas', () => {
    expect(sayNeeds(['a', 'b', 'c'])).toBe('a, b and c need you')
  })
})
