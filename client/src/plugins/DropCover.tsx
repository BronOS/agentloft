// Over a plugin's page while the person holds files over it. No window hears of a drop in another page's frame, and the
// page, which is a stranger to this window's origin, cannot read a dropped folder in every browser. So the page only says
// that files are over it and which folder is at which point of it, and the drop itself comes to this window: what is dropped
// is what the person let go of, never what a page says.
//
// It is in the document for as long as the page is, and only put out of the way while nothing is held. Safari gives a drop to
// the last element the files were over: when that one is gone from the document nobody hears of the drop, and Safari opens
// the file in place of agentloft. So a drop that comes here counts, also when the cover has just been put away.

import { useEffect, useRef, type DragEvent, type ReactNode } from 'react'
import { hasFiles, topsOf, type Top } from '../files/dropped.ts'

/** With nothing held over it for so long, the drag ended somewhere that told nobody. */
const GONE_MS = 2000
/** How long the page may take to say which folder it is: once they are let go, longer, since it is the last time it is asked. */
const ANSWER_MS = 1000
const DROP_ANSWER_MS = 3000

/** The window's questions to a page, which folder is at a point of it, and its answers. */
export class Places {
  #n = 0
  #open = new Map<number, (folder: string | null | undefined) => void>()
  /** Undefined: the page did not answer in time. */
  ask(send: (n: number) => void, ms = ANSWER_MS): Promise<string | null | undefined> {
    const n = ++this.#n
    return new Promise((resolve) => {
      const late = setTimeout(() => this.answer(n, undefined), ms)
      this.#open.set(n, (folder) => (clearTimeout(late), resolve(folder)))
      send(n)
    })
  }
  answer(n: number, folder: string | null | undefined): void {
    this.#open.get(n)?.(folder)
    this.#open.delete(n)
  }
}

export interface DropCoverProps {
  /** Files are held over the page. */
  on: boolean
  /** Asks the page which folder of the project is at this point of it; null for none, undefined when it does not answer, for
   * `ms` when that is given. */
  place: (x: number, y: number, ms?: number) => Promise<string | null | undefined>
  onDrop: (folder: string, tops: Top[]) => void
  /** They were let go, and the page did not say where. */
  onLate: () => void
  /** They left, or were let go. */
  onEnd: () => void
}

export function DropCover({ on, place, onDrop, onLate, onEnd }: DropCoverProps): ReactNode {
  /** What the page said last; undefined before its first word. */
  const folder = useRef<string | null | undefined>(undefined)
  const asking = useRef(false)
  const last = useRef(0)
  const end = useRef(onEnd)
  useEffect(() => {
    end.current = onEnd
  })
  useEffect(() => {
    if (!on) return
    folder.current = undefined
    last.current = performance.now()
    const timer = setInterval(() => performance.now() - last.current > GONE_MS && end.current(), 500)
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && end.current()
    window.addEventListener('keydown', esc, true)
    return () => {
      clearInterval(timer)
      window.removeEventListener('keydown', esc, true)
    }
  }, [on])
  const at = (e: DragEvent, ms?: number) => {
    const box = e.currentTarget.getBoundingClientRect()
    return place(e.clientX - box.left, e.clientY - box.top, ms)
  }
  const over = (e: DragEvent) => {
    if (!hasFiles(e)) return
    e.preventDefault()
    last.current = performance.now()
    e.dataTransfer.dropEffect = folder.current === null ? 'none' : 'copy'
    // Held still too: the page may open a folder under it, or scroll.
    if (asking.current) return
    asking.current = true
    void at(e).then((now) => {
      // A page that is busy has not said that nobody takes them: what it said before stands.
      if (now !== undefined) folder.current = now
      asking.current = false
    })
  }
  return (
    <div
      className={on ? 'dropcover on' : 'dropcover'}
      aria-hidden="true"
      onDragEnter={over}
      onDragOver={over}
      onDragLeave={onEnd}
      onDrop={(e) => {
        if (!hasFiles(e)) return
        e.preventDefault()
        const tops = topsOf(e.dataTransfer)
        // Where it is now, not where it was when the page said its last word.
        void at(e, DROP_ANSWER_MS).then((to) => {
          if (tops.length === 0 || to === null) return
          if (to === undefined) onLate()
          else onDrop(to, tops)
        })
        onEnd()
      }}
      // No browser tells of the pointer while something is dragged.
      onPointerMove={onEnd}
      onPointerDown={onEnd}
    />
  )
}
