// A text as core shows it by itself: line numbers and the text, read only. It stands in until a plugin's view opens text.
// The lines are drawn in blocks of a known height, so the browser lays out only those in sight: a text may have 16 MB.

import { useLayoutEffect, useMemo, useRef, type CSSProperties, type ReactNode } from 'react'

/** One line's height in pixels, as files.css has it. */
const LINE = 19
const BLOCK = 200

export function PlainText({ text, line }: { text: string; line: number | null }): ReactNode {
  const box = useRef<HTMLDivElement>(null)
  const { blocks, count } = useMemo(() => {
    const lines = text.split(/\r\n|\r|\n/)
    const out: { from: number; lines: string[] }[] = []
    for (let from = 0; from < lines.length; from += BLOCK) out.push({ from, lines: lines.slice(from, from + BLOCK) })
    return { blocks: out, count: lines.length }
  }, [text])
  const at = line === null ? null : Math.min(line, count) - 1

  // The line it was opened at comes into the upper part of the pane; a text read again stays where it was scrolled to.
  useLayoutEffect(() => {
    const scroller = box.current?.parentElement
    if (scroller && at !== null) scroller.scrollTop = Math.max(0, at * LINE - scroller.clientHeight / 3)
  }, [at])

  return (
    <div className="ftext" ref={box} style={{ '--digits': String(count).length } as CSSProperties}>
      {blocks.map((b) => (
        <div key={b.from} className="fblock" style={{ blockSize: b.lines.length * LINE }}>
          {at !== null && at >= b.from && at < b.from + b.lines.length ? <div className="at" data-line={at + 1} style={{ insetBlockStart: (at - b.from) * LINE }} /> : null}
          <div className="gut" aria-hidden="true">
            {b.lines.map((_, i) => b.from + i + 1).join('\n')}
          </div>
          <pre>{b.lines.join('\n')}</pre>
        </div>
      ))}
    </div>
  )
}
