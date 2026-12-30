// A modal dialog: the native `<dialog>` with `showModal()`, so focus, Esc and the top layer are the browser's.
// A click on the backdrop closes it too (`closedby="any"` where the browser has it, else by script).

import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { Turn } from './armed.tsx'
import { Icon } from './kit.tsx'

/** The open dialogs, the one in front last: what each does when it comes to the front again. */
const stacked: (() => void)[] = []

export function Dialog({
  open,
  onClose,
  title,
  width,
  held = false,
  children,
  foot,
}: {
  open: boolean
  onClose: () => void
  title: ReactNode
  width?: number
  /** The person cannot leave it now: what they said yes to is being done. */
  held?: boolean
  children: ReactNode
  foot?: ReactNode
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const titleId = useId()
  // One that another stood over comes where that one's button was pressed: its yes waits again (ArmedButton).
  const [turn, setTurn] = useState(0)
  useEffect(() => {
    if (!open) return
    const again = () => setTurn((n) => n + 1)
    stacked.push(again)
    return () => {
      const at = stacked.indexOf(again)
      stacked.splice(at, 1)
      if (at === stacked.length) stacked.at(-1)?.()
    }
  }, [open])
  useEffect(() => {
    const d = ref.current
    if (!d) return
    if (open && !d.open) {
      d.showModal()
      // The control marked for it takes focus, else the first field; never the close button (a space typed there would
      // close the dialog).
      const first = d.querySelector<HTMLElement>('[data-autofocus]') ?? d.querySelector<HTMLElement>('.al-dialog-body :is(input, select, textarea):not([disabled])')
      first?.focus()
    }
    if (!open && d.open) d.close()
  }, [open])
  useEffect(() => {
    // A click on the backdrop closes it, for browsers without `closedby` (Safari); Esc is the keyboard's way, the
    // dialog's own. Where `closedby` works, the browser does it alone.
    const d = ref.current
    if (!d || 'closedBy' in HTMLDialogElement.prototype) return
    // Outside the dialog's box: a click on its own padding targets the dialog too.
    const outside = (e: MouseEvent) => {
      const r = d.getBoundingClientRect()
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom
    }
    // Only a press that began there too: one that began inside and ended outside (the content moved under it, or the
    // pointer did) clicks on the dialog itself, as the element both ends share.
    let fromBackdrop = false
    const onDown = (e: PointerEvent) => void (fromBackdrop = e.target === d && outside(e))
    const onClick = (e: MouseEvent) => {
      if (e.target === d && fromBackdrop && outside(e) && d.getAttribute('closedby') === 'any') d.close()
      fromBackdrop = false
    }
    d.addEventListener('pointerdown', onDown)
    d.addEventListener('click', onClick)
    return () => {
      d.removeEventListener('pointerdown', onDown)
      d.removeEventListener('click', onClick)
    }
  }, [])
  return (
    <dialog
      ref={ref}
      className="al-dialog"
      aria-labelledby={titleId}
      {...{ closedby: held ? 'none' : 'any' }}
      style={width ? { width: `min(${width}px, calc(100vw - 32px))` } : undefined}
      // Esc, for browsers without `closedby`.
      onCancel={(e) => {
        if (held) e.preventDefault()
      }}
      // The event comes a moment after the dialog closed: one opened again meanwhile stays.
      onClose={(e) => {
        if (!e.currentTarget.open) onClose()
      }}
    >
      {open ? (
        <Turn value={turn}>
          <div className="al-dialog-head">
            <h1 id={titleId}>{title}</h1>
            <button type="button" className="al-ghost al-icon al-close" aria-label="Close" disabled={held} onClick={() => ref.current?.close()}>
              <Icon name="close" />
            </button>
          </div>
          <div className="al-dialog-body">{children}</div>
          {foot ? <div className="al-dialog-foot">{foot}</div> : null}
        </Turn>
      ) : null}
    </dialog>
  )
}
