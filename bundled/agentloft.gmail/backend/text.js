// The words of an HTML mail, as plain text for a reader that is a program. It makes no HTML, and nothing of it is ever put in a
// page. One pass from the start to the end: a hostile page costs its own length, and no more.

import { decode } from './entities.js'

const MAX_HTML = 1_000_000
/** What these hold is no text of the mail. */
const HIDDEN = new Set(['script', 'style', 'head', 'title', 'template', 'noscript', 'svg', 'math', 'object', 'select', 'textarea'])
const BLOCK = new Set(
  'address article aside blockquote body br center dd div dl dt fieldset figure footer form h1 h2 h3 h4 h5 h6 header hr li main nav ol p pre section table tr ul'.split(' '),
)
/** After one of these that is never closed, a browser shows nothing more. */
const TO_THE_END = new Set(['script', 'style', 'title', 'textarea'])
/** The longest tag whose quotes are heeded; past it, the first `>` ends it. */
const MAX_TAG = 4_096

export function textOf(html) {
  const s = html.slice(0, MAX_HTML)
  // Only ASCII: a letter that gets longer in lower case would move every place after it.
  const lower = s.replace(/[A-Z]+/g, (x) => x.toLowerCase())
  /** Closed nowhere from here on: not looked for again. */
  const nowhere = new Set()
  /** All the looking for the ends of tags, so that many open quotes do not add up. */
  let budget = 4 * s.length + MAX_TAG
  let out = ''
  let i = 0
  while (i < s.length) {
    const open = s.indexOf('<', i)
    if (open < 0) {
      out += words(s.slice(i))
      break
    }
    out += words(s.slice(i, open))
    if (s.startsWith('<!--', open)) {
      const end = s.indexOf('-->', open + 4)
      if (end < 0) break
      i = end + 3
      continue
    }
    const tag = /^<(\/?)([a-z][a-z0-9]{0,20})/.exec(lower.slice(open, open + 24))
    if (!tag && !/^<[!?/]/.test(s.slice(open, open + 2))) {
      // `a < b`
      out += '<'
      i = open + 1
      continue
    }
    const end = tagEnd(open)
    if (end < 0) break
    i = end + 1
    const [, closing, name] = tag ?? []
    if (!closing && HIDDEN.has(name) && s[end - 1] !== '/') {
      const close = nowhere.has(name) ? -1 : lower.indexOf(`</${name}`, i)
      if (close >= 0) i = close
      else if (TO_THE_END.has(name)) break
      else nowhere.add(name)
    } else if (BLOCK.has(name)) out += name === 'p' && !closing ? '\n\n' : '\n'
    else if ((name === 'td' || name === 'th') && !closing) out += ' '
  }
  return out
    .replace(/[^\S\n]+/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()

  function tagEnd(from) {
    let quote = ''
    for (let k = from + 1; k < s.length && k - from < MAX_TAG && budget-- > 0; k++) {
      if (quote) quote = s[k] === quote ? '' : quote
      else if (s[k] === '>') return k
      else if ((s[k] === '"' || s[k] === "'") && s[k - 1] === '=') quote = s[k]
    }
    return s.indexOf('>', from)
  }
}

/** Text between two tags: its line ends are only spaces in HTML. */
const words = (text) =>
  decode(text)
    .toWellFormed()
    .replace(/[\s\p{Cc}]+/gu, ' ')
