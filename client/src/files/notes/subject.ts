// An open file as what notes are on (ADR 0061).

import type { Subject } from '../../notes/subject.ts'
import type { Passage } from '../../plugins/pageFile.ts'
import { parts } from '../names.ts'
import { compose, lineWords, typedLine } from './compose.ts'

export interface Where {
  project: string
  path: string
}

const isPassage = (x: unknown): x is Passage => {
  const p = x as Partial<Passage> | null
  return typeof p === 'object' && p !== null && typeof p.quote === 'string' && [p.line, p.column, p.endLine, p.endColumn].every(Number.isInteger)
}

export const fileSubject = ({ project, path }: Where): Subject<Passage> => ({
  // As 0.4.0 has it: the notes it kept are found by this.
  key: `${project}:${path}`,
  name: parts(path).name,
  kind: 'file',
  hints: { note: 'A question, or what should change…', whole: 'What you want to say about all of it…' },
  isPlace: isPassage,
  order: (a, b) => a.line - b.line || a.column - b.column,
  at: lineWords,
  compose: (notes) => {
    const text = compose(path, notes)
    return text === null ? null : { text, typed: typedLine(path) }
  },
})
