// The window's one polite live region for "needs you". It is there from the start and empty, so a screen reader
// knows it before anything is said; it is emptied for a moment before each saying, so the same words are heard
// again. Nothing else the window shows is announced on its own.

import { useEffect, useRef, useState, type ReactNode } from 'react'
import { NeedsYouWatch, type NeedsTab } from './needsYou.ts'

/** How long the region stays empty before it says the next words. */
const GAP_MS = 100

export function NeedsYouRegion({ tabs, epoch }: { tabs: readonly NeedsTab[]; /** A new value per connection, and per project shown. */ epoch: string | number }): ReactNode {
  const [text, setText] = useState('')
  const watch = useRef<NeedsYouWatch | null>(null)
  const seenEpoch = useRef(epoch)
  useEffect(() => {
    let gap: ReturnType<typeof setTimeout> | undefined
    const w = new NeedsYouWatch((words) => {
      setText('')
      clearTimeout(gap)
      gap = setTimeout(() => setText(words), GAP_MS)
    })
    watch.current = w
    return () => {
      w.close()
      clearTimeout(gap)
      watch.current = null
    }
  }, [])
  useEffect(() => {
    const w = watch.current
    if (!w) return
    if (seenEpoch.current !== epoch) {
      seenEpoch.current = epoch
      w.reset()
    }
    w.update(tabs)
  }, [tabs, epoch])
  return (
    <div className="al-sr" aria-live="polite" aria-atomic="true">
      {text}
    </div>
  )
}
