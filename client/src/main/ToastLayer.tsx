// The window's toasts, in one stack. An open overlay is a modal dialog, which draws over everything outside it and
// leaves it inert: while one is open, the stack is drawn inside it, so what a press in the overlay came to is seen.

import { useSyncExternalStore, type ReactNode } from 'react'
import { createPortal } from 'react-dom'

function watchOverlays(onChange: () => void): () => void {
  const mo = new MutationObserver(onChange)
  mo.observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['open'] })
  return () => mo.disconnect()
}

const openOverlay = () => document.querySelector<HTMLDialogElement>('dialog.ovl[open]')

export function ToastLayer({ children }: { children: ReactNode }): ReactNode {
  const overlay = useSyncExternalStore(watchOverlays, openOverlay)
  const stack = <div className="toast-stack">{children}</div>
  return overlay ? createPortal(stack, overlay) : stack
}
