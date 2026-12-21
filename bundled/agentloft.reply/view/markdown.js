// The reply's Markdown as a tree of plain nodes, which the page draws with text nodes only: nothing in a reply is
// ever parsed as HTML, and a link is kept only for the web and mail. A small subset, enough for an agent's reply:
// paragraphs, headings, fenced code, lists, quotes, rules, tables kept as written, and inline code, bold, emphasis
// and links. One pass over the text, no pattern that can backtrack: a reply is the agent's, and the agent reads what
// anyone wrote, so a hostile reply must parse as quickly as any other.

/** @typedef {{ t: 'text', text: string } | { t: 'code', text: string } | { t: 'strong' | 'em', c: Inline[] } | { t: 'a', href: string, c: Inline[] }} Inline */
/** @typedef {{ t: 'p' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6' | 'li', c: Inline[] } | { t: 'pre', lang: string, text: string } | { t: 'ul', c: Block[] } | { t: 'ol', start?: number, c: Block[] } | { t: 'quote', c: Block[] } | { t: 'hr' }} Block */

const SAFE_HREF = /^(https?:\/\/|mailto:)/i

/**
 * @param {string} src
 * @returns {Inline[]}
 */
export function inline(src) {
  /** @type {Inline[]} */
  const out = []
  // A marker with no closing one after some point has none after any later point: remember, so a reply full of
  // unclosed marks stays one pass.
  /** @type {Record<string, number>} */
  const none = {}
  // And the last one found: from anywhere between where that search began and where it found one, it is the next.
  /** @type {Record<string, { from: number, at: number }>} */
  const seen = {}
  const find = (mark, from) => {
    if (none[mark] !== undefined && from >= none[mark]) return -1
    const hit = seen[mark]
    if (hit && hit.from <= from && from <= hit.at) return hit.at
    const at = src.indexOf(mark, from)
    if (at < 0) none[mark] = from
    else seen[mark] = { from, at }
    return at
  }
  // Many links may end at the same target: it is judged once.
  /** @type {{ mid: number, end: number, safe: boolean } | null} */
  let judged = null
  const safeAt = (mid, end) => {
    if (!judged || judged.mid !== mid || judged.end !== end) {
      const href = src.slice(mid + 2, end)
      judged = { mid, end, safe: SAFE_HREF.test(href) && !/\s/.test(href) }
    }
    return judged.safe
  }
  const text = (s) => {
    if (!s) return
    const last = out[out.length - 1]
    if (last && last.t === 'text') last.text += s
    else out.push({ t: 'text', text: s })
  }
  let i = 0
  let plain = 0
  const flush = (to) => {
    text(src.slice(plain, to))
  }
  while (i < src.length) {
    const ch = src[i]
    if (ch === '`') {
      const end = find('`', i + 1)
      if (end > i + 1) {
        flush(i)
        out.push({ t: 'code', text: src.slice(i + 1, end) })
        i = plain = end + 1
        continue
      }
    } else if (ch === '*' && src[i + 1] === '*') {
      const end = find('**', i + 2)
      if (end > i + 2) {
        flush(i)
        out.push({ t: 'strong', c: inline(src.slice(i + 2, end)) })
        i = plain = end + 2
        continue
      }
    } else if (ch === '*' && src[i + 1] !== ' ') {
      const end = find('*', i + 1)
      if (end > i + 1) {
        flush(i)
        out.push({ t: 'em', c: inline(src.slice(i + 1, end)) })
        i = plain = end + 1
        continue
      }
    } else if (ch === '[') {
      const mid = find('](', i + 1)
      const end = mid > i ? find(')', mid + 2) : -1
      if (end > mid) {
        if (safeAt(mid, end)) {
          flush(i)
          out.push({ t: 'a', href: src.slice(mid + 2, end), c: inline(src.slice(i + 1, mid)) })
          i = plain = end + 1
          continue
        }
      }
    }
    i++
  }
  flush(src.length)
  return out
}

const FENCE = /^ {0,3}```(.*)$/
const LANG = /^[\w+-]*$/
const FENCE_END = /^ {0,3}```\s*$/
const HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*))?$/
/** Quotes nested deeper than this keep the rest as the innermost quote's text. */
const MAX_QUOTE_DEPTH = 6

const isSpace = (c) => c === ' ' || c === '\t'

/** A fence's language, or null when the line is no fence: what follows the backticks, trimmed, is one word or none. */
function fenceLang(line) {
  const m = FENCE.exec(line)
  if (!m) return null
  const rest = m[1].trim()
  return LANG.test(rest) ? rest : null
}

/** A heading's text without its closing hashes, which count only after a space (`C#` keeps its own). */
function headingText(text) {
  let end = text.length
  while (end > 0 && isSpace(text[end - 1])) end--
  let hashes = end
  while (hashes > 0 && text[hashes - 1] === '#') hashes--
  if (hashes < end && (hashes === 0 || isSpace(text[hashes - 1]))) {
    end = hashes
    while (end > 0 && isSpace(text[end - 1])) end--
  }
  return text.slice(0, end)
}
const RULE = /^ {0,3}([-*_])(\s*\1){2,}\s*$/
const QUOTE = /^ {0,3}>\s?(.*)$/
const BULLET = /^\s*[-*+]\s+(.*)$/
const NUMBER = /^\s*(\d{1,9})[.)]\s+(.*)$/
/** A line indented under a list item: more of that item, after a blank line too. */
const INDENTED = /^(?: {2}|\t)/
const TABLE = /^\s*\|/

/**
 * @param {string} src
 * @param {number} [depth] how many quotes this text sits in
 * @returns {Block[]}
 */
export function parse(src, depth = 0) {
  // Every character a regex's . stops at ends a line: \r, \n, and the Unicode line and paragraph separators. A
  // pattern then never meets one inside a line, where \s would run past it and . could not, and backtrack.
  const lines = src.split(/\r\n?|[\n\u2028\u2029]/)
  /** @type {Block[]} */
  const out = []
  /** @type {string[]} */
  let para = []
  /**
   * The list being read; `gap`: a blank line came after its last item, which a next item or an indented line still
   * joins (a loose list), and anything else ends.
   * @type {{ t: 'ul' | 'ol', start: number, items: string[], gap: boolean } | null}
   */
  let list = null
  const endPara = () => {
    if (para.length) out.push({ t: 'p', c: inline(para.join(' ')) })
    para = []
  }
  const endList = () => {
    if (list) {
      const c = list.items.map((x) => ({ t: /** @type {'li'} */ ('li'), c: inline(x) }))
      out.push(list.t === 'ol' && list.start !== 1 ? { t: 'ol', start: list.start, c } : { t: list.t, c })
    }
    list = null
  }
  const end = () => {
    endPara()
    endList()
  }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    let m
    const lang = fenceLang(line)
    if (lang !== null) {
      end()
      const body = []
      i++
      while (i < lines.length && !FENCE_END.test(lines[i])) body.push(lines[i++])
      out.push({ t: 'pre', lang, text: body.join('\n') })
      continue
    }
    if (!line.trim()) {
      endPara()
      if (list) list.gap = true
      continue
    }
    // After a blank line, only an item or an indented line keeps a list open.
    if (list?.gap && !INDENTED.test(line) && !BULLET.test(line) && !NUMBER.test(line)) endList()
    if ((m = HEADING.exec(line))) {
      end()
      const level = Math.min(6, m[1].length + 1)
      out.push({ t: /** @type {'h2'} */ (`h${level}`), c: inline(headingText(m[2] ?? '')) })
      continue
    }
    if (RULE.test(line)) {
      end()
      out.push({ t: 'hr' })
      continue
    }
    if (depth < MAX_QUOTE_DEPTH && QUOTE.test(line)) {
      end()
      const body = []
      while (i < lines.length && (m = QUOTE.exec(lines[i]))) {
        body.push(m[1])
        i++
      }
      i--
      out.push({ t: 'quote', c: parse(body.join('\n'), depth + 1) })
      continue
    }
    if (TABLE.test(line)) {
      end()
      const body = []
      while (i < lines.length && TABLE.test(lines[i])) body.push(lines[i++])
      i--
      out.push({ t: 'pre', lang: '', text: body.join('\n') })
      continue
    }
    const bullet = BULLET.exec(line)
    const number = bullet ? null : NUMBER.exec(line)
    if (bullet || number) {
      endPara()
      const kind = bullet ? 'ul' : 'ol'
      if (list && list.t !== kind) endList()
      if (!list) list = { t: kind, start: number ? Number(number[1]) : 1, items: [], gap: false }
      list.items.push(bullet ? bullet[1] : number[2])
      list.gap = false
      continue
    }
    if (list) {
      list.items[list.items.length - 1] += ` ${line.trim()}`
      list.gap = false
      continue
    }
    para.push(line.trim())
  }
  end()
  return out
}
