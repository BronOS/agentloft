// A modal dialog: the native `<dialog>` with `showModal()`, so focus, Esc and the top layer are the browser's.
// A click on the backdrop closes it too (`closedby="any"` where the browser has it, else by script).

import { useEffect, useId, useRef, type ReactNode } from 'react'
import { Icon } from './kit.tsx'

export function Dialog({
  open,
  onClose,
  title,
  width,
  children,
  foot,
}: {
  open: boolean
  onClose: () => void
  title: ReactNode
  width?: number
  children: ReactNode
  foot?: ReactNode
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const titleId = useId()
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
      if (e.target === d && fromBackdrop && outside(e)) d.close()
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
      {...{ closedby: 'any' }}
      style={width ? { width: `min(${width}px, calc(100vw - 32px))` } : undefined}
      // The event comes a moment after the dialog closed: one opened again meanwhile stays.
      onClose={(e) => {
        if (!e.currentTarget.open) onClose()
      }}
    >
      {open ? (
        <>
          <div className="al-dialog-head">
            <h1 id={titleId}>{title}</h1>
            <button type="button" className="al-ghost al-icon al-close" aria-label="Close" onClick={() => ref.current?.close()}>
              <Icon name="close" />
            </button>
          </div>
          <div className="al-dialog-body">{children}</div>
          {foot ? <div className="al-dialog-foot">{foot}</div> : null}
        </>
      ) : null}
    </dialog>
  )
}
