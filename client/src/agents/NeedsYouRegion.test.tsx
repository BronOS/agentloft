import { act, cleanup, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NeedsYouRegion } from './NeedsYouRegion.tsx'

afterEach(cleanup)
beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

const tab = (terminal: number, title: string, needs: boolean) => ({ terminal, title, needs })
const region = () => document.querySelector('[aria-live]')

describe('the needs-you region', () => {
  it('is one polite region, there from the start and empty', () => {
    render(<NeedsYouRegion tabs={[tab(1, 'webhooks', false)]} epoch={0} />)
    expect(document.querySelectorAll('[aria-live]').length).toBe(1)
    expect(region()!.getAttribute('aria-live')).toBe('polite')
    expect(region()!.textContent).toBe('')
  })

  it('says a tab that comes to need the person', () => {
    const { rerender } = render(<NeedsYouRegion tabs={[tab(1, 'webhooks', false)]} epoch={0} />)
    rerender(<NeedsYouRegion tabs={[tab(1, 'webhooks', true)]} epoch={0} />)
    act(() => vi.advanceTimersByTime(1600))
    expect(region()!.textContent).toBe('webhooks needs you')
  })

  it('empties itself before it says the same words again, so they are heard again', () => {
    const { rerender } = render(<NeedsYouRegion tabs={[tab(1, 'webhooks', false)]} epoch={0} />)
    rerender(<NeedsYouRegion tabs={[tab(1, 'webhooks', true)]} epoch={0} />)
    act(() => vi.advanceTimersByTime(1600))
    rerender(<NeedsYouRegion tabs={[tab(1, 'webhooks', false)]} epoch={0} />)
    rerender(<NeedsYouRegion tabs={[tab(1, 'webhooks', true)]} epoch={0} />)
    act(() => vi.advanceTimersByTime(1500))
    expect(region()!.textContent).toBe('')
    act(() => vi.advanceTimersByTime(100))
    expect(region()!.textContent).toBe('webhooks needs you')
  })

  it('learns the tabs again when the connection is new', () => {
    const { rerender } = render(<NeedsYouRegion tabs={[tab(1, 'webhooks', false)]} epoch={0} />)
    rerender(<NeedsYouRegion tabs={[tab(1, 'webhooks', true)]} epoch={1} />)
    act(() => vi.advanceTimersByTime(3000))
    expect(region()!.textContent).toBe('')
  })
})
