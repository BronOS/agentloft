// The two texts of a conflict side by side, the lines that differ marked, and the person's choice over each. What is on
// disk stays the version it opened with: Keep mine goes over the text the person has read, and over no newer one.

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { Version } from './documents.ts'
import { differing } from './lines.ts'
import { shownText } from './shownText.ts'
import { useKeysStay } from './Unsaved.tsx'

const BLOCK = 200
/** One line's height in pixels, as files.css has it. */
const LINE = 19

const oneEnd = (text: string) => text.replace(/\r\n?/g, '\n')

function Side({ title, lines, marked, note, children }: { title: string; lines: readonly string[]; marked: readonly boolean[]; note?: string | undefined; children: ReactNode }): ReactNode {
  const box = useRef<HTMLPreElement>(null)
  // The first line that differs comes in sight.
  useEffect(() => {
    const first = marked.indexOf(true)
    if (box.current && first > 0) box.current.scrollTop = Math.max(0, first * LINE - box.current.clientHeight / 3)
  }, [marked])
  const blocks = []
  for (let from = 0; from < lines.length; from += BLOCK) {
    const part = lines.slice(from, from + BLOCK)
    blocks.push(
      <span key={from} className="cblock" style={{ containIntrinsicBlockSize: part.length * LINE }}>
        {part.map((l, i) =>
          marked[from + i] ? (
            // oxlint-disable-next-line react/no-array-index-key -- a line is its place in the text
            <mark key={from + i}>{l || ' '}</mark>
          ) : (
            // oxlint-disable-next-line react/no-array-index-key -- a line is its place in the text
            <span key={from + i}>{l || ' '}</span>
          ),
        )}
      </span>,
    )
  }
  return (
    <div>
      <h3>
        {title}
        <span className="picks">{children}</span>
      </h3>
      {note ? <p>{note}</p> : null}
      {/* The keys scroll it. */}
      {/* oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex, jsx-a11y/prefer-tag-over-role */}
      <pre ref={box} tabIndex={0} role="group" aria-label={title}>
        {blocks}
      </pre>
    </div>
  )
}

export function Compare({ file, mine, disk, keep, take, close }: { file: number; mine: string; disk: Version; keep: (shown: Version) => void; take: (() => void) | null; close: () => void }): ReactNode {
  const [shown, setShown] = useState(disk)
  const a = useMemo(() => shownText(mine).lines, [mine])
  const b = useMemo(() => shownText(shown.text ?? '').lines, [shown])
  const [inA, inB] = useMemo(() => differing(a, b), [a, b])
  // Not by the marks: of two long texts they do not say that lines changed places.
  const alike = useMemo(() => oneEnd(mine) === oneEnd(shown.text ?? ''), [mine, shown])
  const newer = disk.revision !== shown.revision
  const box = useKeysStay(file)
  // The keys come here with the two texts, and a screen reader says what is shown.
  useLayoutEffect(() => box.current?.focus({ preventScroll: true }), [box])
  return (
    // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role -- two texts and their buttons, not a form's fieldset
    <div className="compare" ref={box} tabIndex={-1} role="group" aria-label="Your text and the text on disk">
      <Side title="Yours, not saved" lines={a} marked={inA} note={alike ? 'Only the line ends differ.' : undefined}>
        <button type="button" className="al-small al-ghost" onClick={close}>
          Back
        </button>
        <button type="button" className="al-small" onClick={() => keep(shown)}>
          Keep mine
        </button>
      </Side>
      <Side title="On disk" lines={b} marked={inB} note={alike ? 'The file keeps the ones it has here.' : undefined}>
        {newer ? (
          <button type="button" className="al-small al-primary" onClick={() => setShown(disk)}>
            It changed again: show it
          </button>
        ) : take ? (
          <button type="button" className="al-small" onClick={take}>
            Take this one
          </button>
        ) : null}
      </Side>
    </div>
  )
}
