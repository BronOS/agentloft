// A dialog that is a file of its own, fetched when it is first asked for. When it does not come (the daemon stopped, or
// was updated and serves other files), it says so in its place: a part that is missing would take the whole window down,
// its terminals and open files with it.

import { lazy, type ComponentType } from 'react'
import { Dialog } from './dialog.tsx'

interface Asked {
  onClose: () => void
  /** Without it the dialog is there only while it is open. */
  open?: boolean
}

export function lazyDialog<P extends Asked>(load: () => Promise<ComponentType<P>>) {
  return lazy(() =>
    load().then(
      (shows) => ({ default: shows }),
      () => ({ default: NotLoaded as ComponentType<P> }),
    ),
  )
}

function NotLoaded({ open = true, onClose }: Asked) {
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="This could not be loaded"
      width={420}
      foot={
        <>
          <button type="button" onClick={onClose}>
            Close
          </button>
          <button type="button" className="al-primary" onClick={() => location.reload()}>
            Reload
          </button>
        </>
      }
    >
      agentloft was updated or stopped while this page was open.
    </Dialog>
  )
}
