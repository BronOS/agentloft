// Over a plugin's page while the person holds files over it. No window hears of a drop in another page's frame, and the
// page, which is a stranger to this window's origin, cannot read a dropped folder in every browser. So the page only says
// that files are over it and which folder is at which point of it, and the drop itself comes to this window: what is dropped
// is what the person let go of, never what a page says.

import { useEffect, useRef, type DragEvent, type ReactNode } from 'react'
import { hasFiles, topsOf, type Top } from '../files/dropped.ts'

/** With nothing held over it for so long, the drag ended somewhere that told nobody. */
const GONE_MS = 2000
const ANSWER_MS = 1000

/** The window's questions to a page, which folder is at a point of it, and its answers. */
export class Places {
  #n = 0
  #open = new Map<number, (folder: string | null) => void>()
  /** Null too when the page does not answer. */
  ask(send: (n: number) => void): Promise<string | null> {
    const n = ++this.#n
    return new Promise((resolve) => {
      const late = setTimeout(() => this.answer(n, null), ANSWER_MS)
      this.#open.set(n, (folder) => (clearTimeout(late), resolve(folder)))
      send(n)
    })
  }
  answer(n: number, folder: string | null): void {
    this.#open.get(n)?.(folder)
    this.#open.delete(n)
  }
}

export interface DropCoverProps {
  /** Asks the page which folder of the project is at this point of it; null for none. */
  place: (x: number, y: number) => Promise<string | null>
  onDrop: (folder: string, tops: Top[]) => void
  /** They left, or were let go. */
  onEnd: () => void
}

export function DropCover({ place, onDrop, onEnd }: DropCoverProps): ReactNode {
  /** What the page said last; undefined before its first word. */
  const folder = useRef<string | null | undefined>(undefined)
  const asking = useRef(false)
  const last = useRef(0)
  const end = useRef(onEnd)
  useEffect(() => {
    end.current = onEnd
  })
  useEffect(() => {
    last.current = performance.now()
    const timer = setInterval(() => performance.now() - last.current > GONE_MS && end.current(), 500)
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && end.current()
    window.addEventListener('keydown', esc, true)
    return () => {
      clearInterval(timer)
      window.removeEventListener('keydown', esc, true)
    }
  }, [])
  const at = (e: DragEvent) => {
    const box = e.currentTarget.getBoundingClientRect()
    return place(e.clientX - box.left, e.clientY - box.top)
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
      folder.current = now
      asking.current = false
    })
  }
  return (
    <div
      className="dropcover"
      aria-hidden="true"
      onDragEnter={over}
      onDragOver={over}
      onDragLeave={onEnd}
      onDrop={(e) => {
        if (!hasFiles(e)) return
        e.preventDefault()
        const tops = topsOf(e.dataTransfer)
        // Where it is now, not where it was when the page said its last word.
        void at(e).then((to) => to !== null && tops.length > 0 && onDrop(to, tops))
        onEnd()
      }}
      // No browser tells of the pointer while something is dragged.
      onPointerMove={onEnd}
      onPointerDown={onEnd}
    />
  )
}
