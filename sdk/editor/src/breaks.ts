// A file's line ends, kept through an edit. CodeMirror has one kind of line break inside; a file may mix them. What most
// of its lines end with is the file's own kind, also for a line typed now, and each break of another kind carries a mark
// that moves with the text, goes with it and comes back with an undo. A moved line takes its own along.

import { invertedEffects } from '@codemirror/commands'
import { EditorState, MapMode, RangeSet, RangeValue, StateEffect, StateField, type Extension, type Text, type Transaction } from '@codemirror/state'

type Break = '\n' | '\r\n' | '\r'

class Mark extends RangeValue {
  readonly as: Break
  constructor(as: Break) {
    super()
    this.as = as
  }
  override eq(other: RangeValue): boolean {
    return other instanceof Mark && other.as === this.as
  }
}
// What is typed at its edges is not part of a break, and an empty one is gone.
Mark.prototype.startSide = 1
Mark.prototype.endSide = -1

const MARKS: Record<Break, Mark> = { '\n': new Mark('\n'), '\r\n': new Mark('\r\n'), '\r': new Mark('\r') }

export interface Breaks {
  readonly own: Break
  readonly others: RangeSet<Mark>
}

/** The line ends of another text: with the change that brings it. */
export const setBreaks = StateEffect.define<Breaks>()
const putBack = StateEffect.define<{ at: number; as: Break }>({
  map: ({ at, as }, change) => {
    const to = change.mapPos(at, 1, MapMode.TrackDel)
    return to === null ? undefined : { at: to, as }
  },
})

const breaks = StateField.define<Breaks>({
  create: () => ({ own: '\n', others: RangeSet.empty }),
  update(b, tr) {
    let others = tr.docChanged && b.others.size > 0 ? b.others.map(tr.changes) : b.others
    let own = b.own
    const back = new Map<number, Break>()
    for (const e of tr.effects) {
      if (e.is(setBreaks)) ({ own, others } = e.value)
      else if (e.is(putBack)) back.set(e.value.at, e.value.as)
    }
    if (back.size > 0) {
      others = others.update({ filter: (from) => !back.has(from), add: [...back].map(([at, as]) => MARKS[as].range(at, at + 1)), sort: true })
    }
    return own === b.own && others === b.others ? b : { own, others }
  },
})

/** How the line whose break is at `at` ends. */
function endAt({ own, others }: Breaks, at: number): Break {
  let as = own
  others.between(at, at + 1, (from, _, mark) => {
    if (from === at) as = mark.as
  })
  return as
}

/** The runs of lines CodeMirror moves as one: those with a caret or a selection, joined where they touch. */
function blocks(state: EditorState): { from: number; to: number }[] {
  const out: { from: number; to: number }[] = []
  for (const r of state.selection.ranges) {
    const from = state.doc.lineAt(r.from).number
    let end = state.doc.lineAt(r.to)
    if (!r.empty && r.to === end.from) end = state.doc.lineAt(r.to - 1)
    const last = out.at(-1)
    if (last !== undefined && from <= last.to + 1) last.to = end.number
    else out.push({ from, to: end.number })
  }
  return out
}

/** A move of lines is a removal and an insert to CodeMirror, which would leave the marks behind: each line is given the
 * end it had. A line that had none, the last one, takes that of the line which is last now. */
function moved(tr: Transaction): StateEffect<unknown>[] {
  const was = tr.startState.field(breaks)
  if (was.others.size === 0) return []
  const old: Text = tr.startState.doc
  const all = blocks(tr.startState)
  // Lines moved up: the first change starts with the line above them.
  let first = old.length
  tr.changes.iterChangedRanges((from) => (first = Math.min(first, from)))
  const under = all.find((b) => b.from > 1)
  const up = under !== undefined && first === old.line(under.from - 1).from
  const out: StateEffect<unknown>[] = []
  for (const b of all) {
    if (up ? b.from === 1 : b.to === old.lines) continue
    const top = up ? b.from - 1 : b.from
    const lines = Array.from({ length: b.to - b.from + 2 }, (_, i) => top + i)
    // The old lines, in the order they have now.
    if (up) lines.push(lines.shift()!)
    else lines.unshift(lines.pop()!)
    const end = (n: number) => endAt(was, old.line(n).to)
    lines.forEach((line, i) => {
      const at = tr.newDoc.line(top + i).to
      if (at < tr.newDoc.length) out.push(putBack.of({ at, as: end(line < old.lines ? line : lines.at(-1)!) }))
    })
  }
  return out
}

const moves = EditorState.transactionExtender.of((tr) => (tr.docChanged && tr.isUserEvent('move.line') ? { effects: moved(tr) } : null))

/** The marks a change takes away or gives to another line, for its undo. */
const undone = invertedEffects.of((tr) => {
  if (!tr.docChanged) return []
  const was = tr.startState.field(breaks)
  const out: StateEffect<unknown>[] = []
  tr.changes.iterChangedRanges((from, to) => {
    was.others.between(from, to, (at, end, mark) => {
      if (at >= from && end <= to) out.push(putBack.of({ at, as: mark.as }))
    })
  })
  const back = tr.changes.invertedDesc
  for (const e of tr.effects) {
    if (!e.is(putBack)) continue
    const at = back.mapPos(e.value.at, 1, MapMode.TrackDel)
    // A break that was there before; one the change brought goes with its undo.
    if (at !== null && tr.startState.doc.sliceString(at, at + 1) === '\n' && tr.changes.mapPos(at, 1) === e.value.at) {
      out.push(putBack.of({ at, as: endAt(was, at) }))
    }
  }
  return out
})

export const lineBreaks: Extension = [breaks, moves, undone]

/** A text as CodeMirror has it, with `\n` alone, and the line ends it came with. */
export function readBreaks(text: string): { plain: string; breaks: Breaks } {
  if (!text.includes('\r')) return { plain: text, breaks: { own: '\n', others: RangeSet.empty } }
  const count: Record<Break, number> = { '\n': 0, '\r\n': 0, '\r': 0 }
  const all: Break[] = []
  const plain = text.replace(/\r\n?|\n/g, (m) => {
    count[m as Break]++
    all.push(m as Break)
    return '\n'
  })
  const own = (Object.keys(count) as Break[]).reduce((a, b) => (count[b] > count[a] ? b : a))
  if (count[own] === all.length) return { plain, breaks: { own, others: RangeSet.empty } }
  const marks = []
  for (let i = 0, at = plain.indexOf('\n'); at !== -1; i++, at = plain.indexOf('\n', at + 1)) {
    if (all[i] !== own) marks.push(MARKS[all[i]!].range(at, at + 1))
  }
  return { plain, breaks: { own, others: RangeSet.of(marks) } }
}

/** The whole text, with the line ends of its file. */
export function wholeText(state: EditorState): string {
  const { own, others } = state.field(breaks)
  const { doc } = state
  if (others.size === 0) return doc.sliceString(0, doc.length, own)
  const out: string[] = []
  let done = 0
  for (const c = others.iter(); c.value !== null; c.next()) {
    if (c.from < done || doc.sliceString(c.from, c.from + 1) !== '\n') continue
    out.push(doc.sliceString(done, c.from, own), c.value.as)
    done = c.from + 1
  }
  out.push(doc.sliceString(done, doc.length, own))
  return out.join('')
}
