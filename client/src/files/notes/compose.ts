// The notes on a file as one text for an agent, and the line typed after it.

import { clean, composeNotes } from '../../notes/compose.ts'
import { count, type Notes } from '../../notes/store.ts'
import type { Passage } from '../../plugins/pageFile.ts'

/** The longest typed line (the send gate's). */
const MAX_TYPED = 200

export function lineWords({ line, endLine, endColumn }: Passage): string {
  // A passage that ends at the very start of a line is not on it.
  const last = endColumn === 0 ? Math.max(line, endLine - 1) : endLine
  return line === last ? `Line ${line}` : `Lines ${line} to ${last}`
}

/** Null when there is nothing to send. */
export function compose(path: string, n: Notes<Passage>): string | null {
  return count(n) === 0 ? null : composeNotes(`My notes on the file ${clean(path).replaceAll('\n', ' ')}`, { kind: 'file', at: lineWords }, n)
}

const asks = (what: string) => `These are my notes on ${what}. Please go through each one.`

/** The line typed after the notes, so the agent reads it as the person's own words (ADR 0040). A path that no agent takes
 * in such a line is left out: the text above names it. */
export function typedLine(path: string): string {
  const named = asks(path)
  return [...named].length > MAX_TYPED || /[\p{Cc}\p{Cf}\u{2028}\u{2029}@]/u.test(path) ? asks('this file') : named
}
