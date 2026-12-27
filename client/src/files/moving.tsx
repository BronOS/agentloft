// The line among the toasts for files on their way, down or up: what goes where, how far it is, Cancel. The line of
// docs/ux/screens/files.html.

import { useSyncExternalStore, type ReactNode } from 'react'
import { Icon } from '../ui/kit.tsx'
import { pin } from '../ui/toast.tsx'
import { sizeWords } from './names.ts'
import './moving.css'

/** One that is over sooner needs no words. */
export const SOON_MS = 600

export interface Way {
  text: string
  /** Ready, and waits for this press. */
  save?: () => void
  /** `null`: not known yet. */
  at: { sent: number; total: number } | null
}

export interface Moving {
  go(next: Way): void
  /** Shows it now, not only when it has taken a moment. */
  show(): void
  /** Takes it away; whether the person has seen it. */
  end(): boolean
}

export function moving(icon: 'download' | 'upload', first: Way, cancel: () => void): Moving {
  let way = first
  const heard = new Set<() => void>()
  let unpin: (() => void) | null = null
  let seen = false
  const show = () => {
    clearTimeout(timer)
    seen = true
    unpin ??= pin(<Line icon={icon} read={() => way} on={(l) => (heard.add(l), () => void heard.delete(l))} cancel={cancel} />)
  }
  const timer = setTimeout(show, SOON_MS)
  return {
    go: (next) => {
      way = next
      for (const l of heard) l()
    },
    show,
    end: () => {
      clearTimeout(timer)
      unpin?.()
      unpin = null
      return seen
    },
  }
}

function Line({ icon, read, on, cancel }: { icon: 'download' | 'upload'; read: () => Way; on: (l: () => void) => () => void; cancel: () => void }): ReactNode {
  const { text, at, save } = useSyncExternalStore(on, read)
  return (
    <div className="moveline">
      <div>
        <Icon name={icon} />
        <span className="what" title={text}>
          {text}
        </span>
        {at ? (
          // Every half second: for the eye alone.
          <span className="much" aria-hidden="true">
            {sizeWords(Math.min(at.sent, at.total))} of {sizeWords(at.total)}
          </span>
        ) : null}
        {save ? (
          <button type="button" className="al-primary al-small" onClick={save}>
            Save…
          </button>
        ) : null}
        <button type="button" className="al-ghost al-icon al-small" aria-label={`Cancel: ${text}`} title="Cancel" onClick={cancel}>
          <Icon name="close" />
        </button>
      </div>
      {at ? <progress max={Math.max(at.total, 1)} value={Math.min(at.sent, at.total)} aria-label={text} /> : null}
    </div>
  )
}
