// Notes as text for an agent.

import type { Notes } from './store.ts'
import type { Place, Subject } from './subject.ts'

/** The most of a quote that is sent: the agent has what it is from. */
export const QUOTE_LINES = 40
export const QUOTE_LENGTH = 2000
/** The most one send holds, in bytes of UTF-8 (the daemon's). */
export const MAX_SEND = 64 * 1024

/** Without what an agent's terminal would read as keys. */
// oxlint-disable-next-line no-control-regex -- taking them out is the point
export const clean = (s: string) => s.replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '')

function quoted(quote: string, pad: string): string[] {
  const all = clean(quote)
  const lines = all.slice(0, QUOTE_LENGTH).split('\n')
  const cut = lines.length > QUOTE_LINES || all.length > QUOTE_LENGTH
  return [...lines.slice(0, QUOTE_LINES).map((l) => `${pad}> ${l}`.trimEnd()), ...(cut ? [`${pad}> …`] : [])]
}

function said(text: string, pad: string): string[] {
  return clean(text).trim().split('\n').map((l, i) => `${pad}${i ? '      ' : 'Note: '}${l}`.trimEnd())
}

/** `head`, then the comment on the whole, then each note with its place and the text it is on. */
export function composeNotes<P extends Place>(head: string, s: Pick<Subject<P>, 'kind' | 'at'>, n: Notes<P>): string {
  const whole = clean(n.whole).trim()
  const items = n.notes.map((x, i) => {
    const number = `${i + 1}. `
    const pad = ' '.repeat(number.length)
    const where = x.gone ? 'Text that is no longer there' : s.at(x.on)
    const lines = [...(where ? [`${pad}${where}:`] : []), ...quoted(x.on.quote, pad), ...said(x.text, pad)].join('\n')
    return number + lines.slice(pad.length)
  })
  return [head, ...(whole ? [`On the whole ${s.kind}: ${whole}`] : []), ...items].join('\n\n')
}

export const tooLong = (text: string): boolean => new TextEncoder().encode(text).length > MAX_SEND
