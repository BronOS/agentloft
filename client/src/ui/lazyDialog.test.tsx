// A dialog whose file does not come, as when the daemon is stopped or was updated: the window stays, and says so.

import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { Suspense } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { lazyDialog } from './lazyDialog.tsx'

afterEach(cleanup)

it('says that it could not be loaded, and leaves the rest of the window as it is', async () => {
  const Folders = lazyDialog<{ onClose: () => void }>(() => Promise.reject(new TypeError('Failed to fetch dynamically imported module')))
  const onClose = vi.fn()
  render(
    <>
      <p>a terminal</p>
      <Suspense fallback={null}>
        <Folders onClose={onClose} />
      </Suspense>
    </>,
  )
  expect(await screen.findByRole('dialog', { name: 'This could not be loaded' })).toBeTruthy()
  expect(screen.getByText('a terminal')).toBeTruthy()
  expect(screen.getByRole('button', { name: 'Reload' })).toBeTruthy()
  // The head has a Close of its own.
  fireEvent.click(screen.getAllByRole('button', { name: 'Close' }).at(-1)!)
  expect(onClose).toHaveBeenCalled()
})
