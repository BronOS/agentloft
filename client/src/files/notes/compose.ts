// The notes on a file as one text for an agent, and the line typed after it.

import { count, type FileNotes, type Note } from './store.ts'

/** The most of a quote that is sent: the agent has the file, and the line numbers. */
export const QUOTE_LINES = 40
export const QUOTE_LENGTH = 2000
/** The most one send holds, in bytes of UTF-8 (the daemon's). */
export const MAX_SEND = 64 * 1024
/** The longest typed line (the send gate's). */
const MAX_TYPED = 200

/** Without what an agent's terminal would read as keys. */
// oxlint-disable-next-line no-control-regex -- taking them out is the point
const clean = (s: string) => s.replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '')

export function lineWords(n: Note): string {
  const { line, endLine, endColumn } = n.on
  // A passage that ends at the very start of a line is not on it.
  const last = endColumn === 0 ? Math.max(line, endLine - 1) : endLine
  return line === last ? `Line ${line}` : `Lines ${line} to ${last}`
}

function quoted(quote: string, pad: string): string[] {
  const all = clean(quote)
  const lines = all.slice(0, QUOTE_LENGTH).split('\n')
  const cut = lines.length > QUOTE_LINES || all.length > QUOTE_LENGTH
  return [...lines.slice(0, QUOTE_LINES).map((l) => `${pad}> ${l}`.trimEnd()), ...(cut ? [`${pad}> …`] : [])]
}

function said(text: string, pad: string): string[] {
  return clean(text).trim().split('\n').map((l, i) => `${pad}${i ? '      ' : 'Note: '}${l}`.trimEnd())
}

/** Null when there is nothing to send. */
export function compose(path: string, n: FileNotes): string | null {
  if (count(n) === 0) return null
  const whole = clean(n.whole).trim()
  const items = n.notes.map((x, i) => {
    const head = `${i + 1}. `
    const pad = ' '.repeat(head.length)
    return [`${head}${x.gone ? 'Text that is no longer there' : lineWords(x)}:`, ...quoted(x.on.quote, pad), ...said(x.text, pad)].join('\n')
  })
  return [`My notes on the file ${clean(path).replaceAll('\n', ' ')}`, ...(whole ? [`On the whole file: ${whole}`] : []), ...items].join('\n\n')
}

const asks = (what: string) => `These are my notes on ${what}. Please go through each one.`

/** The line typed after the notes, so the agent reads it as the person's own words (ADR 0040). A path that no agent takes
 * in such a line is left out: the text above names it. */
export function typedLine(path: string): string {
  const named = asks(path)
  return [...named].length > MAX_TYPED || /[\p{Cc}\p{Cf}\u{2028}\u{2029}@]/u.test(path) ? asks('this file') : named
}

export const tooLong = (text: string): boolean => new TextEncoder().encode(text).length > MAX_SEND
