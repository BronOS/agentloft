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

describe('a dialog', () => {
  it('a press that starts inside it and ends on the backdrop does not close it', () => {
    const { onClose, dialog } = rig()
    // The click goes to the element both ends of the press share: the dialog itself, as a backdrop click does.
    fireEvent.pointerDown(screen.getByRole('button', { name: 'Open' }))
    fireEvent.click(dialog)
    expect(onClose).not.toHaveBeenCalled()
    expect((dialog as HTMLDialogElement).open).toBe(true)
  })

  it('a press on the backdrop closes it', () => {
    const { onClose, dialog } = rig()
    fireEvent.pointerDown(dialog)
    fireEvent.click(dialog)
    expect(onClose).toHaveBeenCalled()
  })
})
