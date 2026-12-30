// The button that waits before it says yes: in a dialog that just came, and in one that came to the front again.

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ARM_MS, ArmedButton } from './armed.tsx'
import { Dialog } from './dialog.tsx'

afterEach(cleanup)

const both = (upper: boolean) => (
  <>
    <Dialog open onClose={() => {}} title="Under" foot={<ArmedButton>Make it</ArmedButton>}>
      <input aria-label="kept" />
    </Dialog>
    {upper ? (
      <Dialog open onClose={() => {}} title="Over" foot={<ArmedButton>Upload</ArmedButton>}>
        over
      </Dialog>
    ) : null}
  </>
)
const under = () => screen.getByRole('button', { name: 'Make it', hidden: true }) as HTMLButtonElement

describe('an approving button', () => {
  it('the_approval_is_not_armed_at_once', () => {
    vi.useFakeTimers()
    try {
      const pressed: string[] = []
      render(<ArmedButton onClick={() => void pressed.push('click')}>Install</ArmedButton>)
      const b = screen.getByRole('button', { name: 'Install' }) as HTMLButtonElement
      expect(b.disabled).toBe(true)
      fireEvent.click(b)
      expect(pressed).toEqual([])
      act(() => void vi.advanceTimersByTime(999))
      expect(b.disabled).toBe(true)
      act(() => void vi.advanceTimersByTime(1))
      expect(b.disabled).toBe(false)
      // A held key never presses it.
      const held = fireEvent.keyDown(b, { key: 'Enter', repeat: true })
      expect(held).toBe(false)
      fireEvent.click(b)
      expect(pressed).toEqual(['click'])
    } finally {
      vi.useRealTimers()
    }
  })
})

it('a dialog that another stood over is armed anew, and stays the one that was there', () => {
  vi.useFakeTimers()
  try {
    const at = render(both(false))
    fireEvent.change(screen.getByLabelText('kept'), { target: { value: 'typed' } })
    act(() => void vi.advanceTimersByTime(ARM_MS))
    expect(under().disabled).toBe(false)
    at.rerender(both(true))
    act(() => void vi.advanceTimersByTime(ARM_MS))
    at.rerender(both(false))
    expect(under().disabled).toBe(true)
    act(() => void vi.advanceTimersByTime(ARM_MS - 1))
    expect(under().disabled).toBe(true)
    act(() => void vi.advanceTimersByTime(1))
    expect(under().disabled).toBe(false)
    expect((screen.getByLabelText('kept') as HTMLInputElement).value).toBe('typed')
  } finally {
    vi.useRealTimers()
  }
})
