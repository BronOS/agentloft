import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Dialog } from './dialog.tsx'

afterEach(cleanup)

function rig() {
  const onClose = vi.fn()
  render(
    <Dialog open onClose={onClose} title="Open a project">
      <button type="button">Open</button>
    </Dialog>,
  )
  return { onClose, dialog: screen.getByRole('dialog', { name: 'Open a project' }) }
}

// The fallback for browsers without `closedby` (Safari): where it works, the browser closes the dialog alone.
describe('a dialog without closedby', () => {
  it('runs where the browser has no closedby', () => {
    expect('closedBy' in HTMLDialogElement.prototype).toBe(false)
  })

  it('a press that starts inside it and ends on the backdrop does not close it', () => {
    const { onClose, dialog } = rig()
    // The click goes to the element both ends of the press share: the dialog itself, as a backdrop click does.
    fireEvent.pointerDown(screen.getByRole('button', { name: 'Open' }))
    fireEvent.click(dialog, { clientX: -10, clientY: -10 })
    expect(onClose).not.toHaveBeenCalled()
    expect((dialog as HTMLDialogElement).open).toBe(true)
  })

  it('a press on the backdrop closes it', () => {
    const { onClose, dialog } = rig()
    fireEvent.pointerDown(dialog, { clientX: -10, clientY: -10 })
    fireEvent.click(dialog, { clientX: -10, clientY: -10 })
    expect(onClose).toHaveBeenCalled()
  })

  it('a press on its own padding does not close it', () => {
    const { onClose, dialog } = rig()
    fireEvent.pointerDown(dialog, { clientX: 0, clientY: 0 })
    fireEvent.click(dialog, { clientX: 0, clientY: 0 })
    expect(onClose).not.toHaveBeenCalled()
  })
})
