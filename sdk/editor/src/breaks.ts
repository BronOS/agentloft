// A file's line ends, kept through an edit. CodeMirror has one kind of line break inside; a file may mix them. What most
// of its lines end with is the file's own kind, also for a line typed now, and each break of another kind carries a mark
// that moves with the text, goes with it and comes back with an undo.

import { invertedEffects } from '@codemirror/commands'
import { MapMode, RangeSet, RangeValue, StateEffect, StateField, type EditorState, type Extension } from '@codemirror/state'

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

/** The marks a change takes away, for its undo. */
const undone = invertedEffects.of((tr) => {
  const { others } = tr.startState.field(breaks)
  if (!tr.docChanged || others.size === 0) return []
  const out: StateEffect<unknown>[] = []
  tr.changes.iterChangedRanges((from, to) => {
    others.between(from, to, (at, end, mark) => {
      if (at >= from && end <= to) out.push(putBack.of({ at, as: mark.as }))
    })
  })
  return out
})

export const lineBreaks: Extension = [breaks, undone]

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
