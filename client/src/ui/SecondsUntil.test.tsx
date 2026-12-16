import { act, cleanup, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { SecondsUntil } from './kit.tsx'

beforeEach(() => vi.useFakeTimers())
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe('SecondsUntil', () => {
  it('counts down to the next try, and stops at 0', async () => {
    const { container } = render(<SecondsUntil at={Date.now() + 3000} />)
    expect(container.textContent).toBe('3')
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1100)
    })
    expect(container.textContent).toBe('2')
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000)
    })
    expect(container.textContent).toBe('0')
  })
})
