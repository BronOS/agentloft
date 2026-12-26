// A text as core shows it by itself: line numbers and the text, read only. It stands in until a plugin's view opens text.
// The lines are drawn in blocks of a known height, so the browser lays out only those in sight: a text may have 16 MB.

import { memo, useLayoutEffect, useMemo, useRef, type CSSProperties, type ReactNode } from 'react'
import type { ShownText } from './shownText.ts'

/** One line's height in pixels, as files.css has it. */
const LINE = 19
const BLOCK = 200

/** Drawn again only for another text or line: the window draws itself often, and a text may be long. */
export const PlainText = memo(function PlainText({ shown, line, atId }: { shown: ShownText; line: number | null; atId: string }): ReactNode {
  const box = useRef<HTMLDivElement>(null)
  const count = shown.lines.length
  const blocks = useMemo(() => {
    const out: { from: number; size: number; numbers: string; text: string }[] = []
    for (let from = 0; from < count; from += BLOCK) {
      const lines = shown.lines.slice(from, from + BLOCK)
      out.push({ from, size: lines.length, numbers: lines.map((_, i) => from + i + 1).join('\n'), text: lines.join('\n') })
    }
    return out
  }, [shown, count])
  // A line that is not shown is not marked: the last one shown is another line.
  const at = line === null || (line > count && shown.moreLines) ? null : Math.min(line, count) - 1

  // The line it was opened at comes into the upper part of the pane; a text read again stays where it was scrolled to.
  useLayoutEffect(() => {
    const scroller = box.current?.parentElement
    if (scroller && at !== null) scroller.scrollTop = Math.max(0, at * LINE - scroller.clientHeight / 3)
  }, [at])

  return (
    <div className="ftext" ref={box} style={{ '--digits': String(count).length } as CSSProperties}>
      {/* The mark is colour alone: the pane says it in words too. */}
      {at === null ? null : (
        <span className="al-sr" id={atId}>
          Opened at line {at + 1}
        </span>
      )}
      {blocks.map((b) => (
        <div key={b.from} className="fblock" style={{ blockSize: b.size * LINE }}>
          {at !== null && at >= b.from && at < b.from + b.size ? <div className="at" data-line={at + 1} style={{ insetBlockStart: (at - b.from) * LINE }} /> : null}
          <div className="gut" aria-hidden="true">
            {b.numbers}
          </div>
          <pre>{b.text}</pre>
        </div>
      ))}
    </div>
  )
})
