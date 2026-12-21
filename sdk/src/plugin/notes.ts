// The one shape every plugin sends a person's notes in: what they are about, a line of intro, a line saying what the
// notes are about, then the notes, numbered, each quote set apart from its note.

import { AgentloftError } from './errors.ts'

/**
 * One note: the passage it is about, when it quotes one, and what the person wrote.
 * @input
 */
export interface Note {
  readonly quote?: string
  readonly text: string
}

/**
 * What `composeNotes` composes.
 * @input
 */
export interface ComposeNotesInput {
  /** The first line: what the notes are about (a reply, a file, a page). */
  readonly about: string
  /** Defaults to "My notes on your last reply." */
  readonly intro?: string
  readonly notes: readonly Note[]
}

/**
 * A part as text the gate takes: line ends as LF, and no control character but tab and newline. A terminal's colour
 * or cursor sequence (ESC [ …) goes whole; any other control goes alone.
 */
function clean(s: string): string {
  return s
    .replace(/\r\n?/g, '\n')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '')
}

/** The most one sent text may hold, in bytes of UTF-8: the send gate's own cap. */
const MAX_BYTES = 64 * 1024

const INTRO = 'My notes on your last reply.'
const EVERY = 'Each note quotes the passage it is about.'
const MIXED = 'Notes that quote a passage are about that passage; the others are about the whole reply.'

/**
 * The text of a person's notes, ready to send to an agent: the about line; the intro; a line saying what the notes are
 * about (that each quotes its passage, when every one quotes one; else that the others are about the whole reply);
 * then the notes, numbered. A note that quotes gives each quoted line after `> ` and then `Note: ` and the note; one
 * that does not says `(whole reply)` instead. Lines after a note's first are indented under its number. Control
 * characters other than tab and newline are taken out of every part (a terminal's colour sequence whole), so the
 * send gate never refuses the text for one; a quote with nothing left counts as none. Pure: the same input gives the
 * same text.
 *
 * Throws `badParams` for no notes or an empty one (nothing left once the controls are out), and `limited` (reason
 * `tooBig`) past 64 KiB of UTF-8.
 */
export function composeNotes(input: ComposeNotesInput): string {
  const notes = input?.notes
  if (typeof input?.about !== 'string' || clean(input.about).trim() === '') {
    throw new AgentloftError('badParams', 'composeNotes needs the about line')
  }
  if (!Array.isArray(notes) || notes.length === 0) {
    throw new AgentloftError('badParams', 'composeNotes needs at least one note')
  }
  let everyQuotes = true
  const items = notes.map((note, i) => {
    if (typeof note?.text !== 'string' || clean(note.text).trim() === '') {
      throw new AgentloftError('badParams', `note ${i + 1} is empty`)
    }
    if (note.quote !== undefined && typeof note.quote !== 'string') {
      throw new AgentloftError('badParams', `note ${i + 1}: its quote is text`)
    }
    const head = `${i + 1}. `
    const indent = ' '.repeat(head.length)
    const quoted = note.quote === undefined ? '' : clean(note.quote)
    const quotes = quoted.trim() !== ''
    everyQuotes &&= quotes
    const first = quotes ? quoted.split('\n').map((line) => (line === '' ? '>' : `> ${line}`)) : ['(whole reply)']
    const said = clean(note.text).split('\n')
    const body = [`Note: ${said[0]}`, ...said.slice(1).map((line) => ' '.repeat('Note: '.length) + line)]
    return [head + first[0], ...first.slice(1).map((l) => indent + l), ...body.map((l) => indent + l)].join('\n')
  })
  const about = clean(input.about)
  const intro = clean(input.intro ?? INTRO)
  const text = [about, '', intro, everyQuotes ? EVERY : MIXED, '', ...items].join('\n')
  if (new TextEncoder().encode(text).length > MAX_BYTES) {
    throw new AgentloftError('limited', 'the notes are over 64 KiB', { reason: 'tooBig' })
  }
  return text
}
