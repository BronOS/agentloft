import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { App, type AppContext } from '../context.ts'
import { Rooms } from './Rooms.tsx'

afterEach(cleanup)

function show(roomPauseAfter: number | null) {
  const call = vi.fn(() => Promise.resolve({}))
  render(
    <App.Provider value={{ session: { call }, model: { settings: { roomPauseAfter, roomMemberPlace: 'group' } } } as unknown as AppContext}>
      <Rooms />
    </App.Provider>,
  )
  return call
}

it('saves a number within its bounds, and puts back one that is not', () => {
  const call = show(100)
  const n = screen.getByLabelText('Deliveries before it pauses') as HTMLInputElement
  n.value = '0'
  fireEvent.blur(n)
  expect(call).not.toHaveBeenCalled()
  expect(n.value).toBe('100')
  n.value = '40'
  fireEvent.blur(n)
  expect(call).toHaveBeenCalledWith('settings.set', { key: 'roomPauseAfter', value: 40 })
})

it('turned off, it warns and the number rests', () => {
  const call = show(null)
  expect(screen.getByText('Rooms no longer stop by themselves')).toBeTruthy()
  expect((screen.getByLabelText('Deliveries before it pauses') as HTMLInputElement).disabled).toBe(true)
  fireEvent.click(screen.getByRole('switch'))
  expect(call).toHaveBeenCalledWith('settings.set', { key: 'roomPauseAfter', value: 100 })
})

it('says where new members open, and saves another place', () => {
  const call = show(100)
  expect((screen.getByLabelText('A tab group') as HTMLInputElement).checked).toBe(true)
  fireEvent.click(screen.getByLabelText('A split'))
  expect(call).toHaveBeenCalledWith('settings.set', { key: 'roomMemberPlace', value: 'split' })
})
