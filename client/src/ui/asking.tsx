// A dialog that something under way asks the person with, from outside the page's own parts: shown until it is answered.

import type { ReactNode } from 'react'
import { createRoot } from 'react-dom/client'

/** `dialog` is given what to call with the answer, once. */
export function asking<T>(dialog: (answer: (with_: T) => void) => ReactNode): Promise<T> {
  return new Promise((resolve) => {
    const place = document.body.appendChild(document.createElement('div'))
    const root = createRoot(place)
    root.render(
      dialog((answer) => {
        resolve(answer)
        // The browser gives the keys back only from a dialog that is closed, not from one that goes away.
        for (const d of place.querySelectorAll('dialog')) d.close()
        // Not while it still draws or closes.
        setTimeout(() => {
          root.unmount()
          place.remove()
        })
      }),
    )
  })
}
