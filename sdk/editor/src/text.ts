// Two questions about a text: what turns one into another, and how it is indented.

import { diff } from '@codemirror/merge'
import type { ChangeSpec, Text } from '@codemirror/state'

/** Time for finding what differs; past it, larger parts are replaced. */
const DIFF_MS = 200

/** The changes that make `next` of `doc`, few and small, so what lies between them stays where it is. */
export function changesTo(doc: Text, next: string): ChangeSpec[] {
  if (doc.length === 0) return next === '' ? [] : [{ from: 0, insert: next }]
  return diff(doc.toString(), next, { scanLimit: 2000, timeout: DIFF_MS }).map((c) => ({ from: c.fromA, to: c.toA, insert: next.slice(c.fromB, c.toB) }))
}

/** One step of a text's own indentation: a tab, or as many spaces as its lines go in by most often. */
export function indentOf(doc: Text): string {
  let tabs = 0
  let before = 0
  const steps = new Map<number, number>()
  const last = Math.min(doc.lines, 1000)
  for (let n = 1; n <= last; n++) {
    const [, space = ''] = /^([ \t]*)[^\s*]/.exec(doc.line(n).text.slice(0, 200)) ?? []
    if (space.startsWith('\t')) tabs++
    const by = space.length - before
    if (by === 2 || by === 4 || by === 8) steps.set(by, (steps.get(by) ?? 0) + 1)
    if (space !== '' || /^\S/.test(doc.line(n).text)) before = space.length
  }
  const [by, times] = [...steps].reduce((a, b) => (b[1] > a[1] ? b : a), [2, 0])
  return tabs > times ? '\t' : ' '.repeat(by)
}
