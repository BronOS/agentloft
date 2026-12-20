// The reply's Markdown as a tree of plain nodes, which the page draws with text nodes only: nothing in a reply is
// ever parsed as HTML, and a link is kept only for the web and mail. A small subset, enough for an agent's reply:
// paragraphs, headings, fenced code, lists, quotes, rules, tables kept as written, and inline code, bold, emphasis
// and links. One pass over the text, no pattern that can backtrack.

/** @typedef {{ t: 'text', text: string } | { t: 'code', text: string } | { t: 'strong' | 'em', c: Inline[] } | { t: 'a', href: string, c: Inline[] }} Inline */
/** @typedef {{ t: 'p' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6' | 'li', c: Inline[] } | { t: 'pre', lang: string, text: string } | { t: 'ul' | 'ol', c: Block[] } | { t: 'quote', c: Block[] } | { t: 'hr' }} Block */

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
  const find = (mark, from) => {
    if (none[mark] !== undefined && from >= none[mark]) return -1
    const at = src.indexOf(mark, from)
    if (at < 0) none[mark] = from
    return at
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
        const href = src.slice(mid + 2, end)
        if (SAFE_HREF.test(href) && !/\s/.test(href)) {
          flush(i)
          out.push({ t: 'a', href, c: inline(src.slice(i + 1, mid)) })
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

const FENCE = /^ {0,3}```\s*([\w+-]*)\s*$/
const FENCE_END = /^ {0,3}```\s*$/
const HEADING = /^ {0,3}(#{1,6})\s+(.*?)\s*#*\s*$/
const RULE = /^ {0,3}([-*_])(\s*\1){2,}\s*$/
const QUOTE = /^ {0,3}>\s?(.*)$/
const BULLET = /^\s*[-*+]\s+(.*)$/
const NUMBER = /^\s*\d{1,9}[.)]\s+(.*)$/
const TABLE = /^\s*\|/

/**
 * @param {string} src
 * @returns {Block[]}
 */
export function parse(src) {
  const lines = src.replace(/\r\n?/g, '\n').split('\n')
  /** @type {Block[]} */
  const out = []
  /** @type {string[]} */
  let para = []
  /** @type {{ t: 'ul' | 'ol', items: string[] } | null} */
  let list = null
  const endPara = () => {
    if (para.length) out.push({ t: 'p', c: inline(para.join(' ')) })
    para = []
  }
  const endList = () => {
    if (list) out.push({ t: list.t, c: list.items.map((x) => ({ t: 'li', c: inline(x) })) })
    list = null
  }
  const end = () => {
    endPara()
    endList()
  }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    let m
    if ((m = FENCE.exec(line))) {
      end()
      const body = []
      i++
      while (i < lines.length && !FENCE_END.test(lines[i])) body.push(lines[i++])
      out.push({ t: 'pre', lang: m[1], text: body.join('\n') })
      continue
    }
    if (!line.trim()) {
      end()
      continue
    }
    if ((m = HEADING.exec(line))) {
      end()
      const level = Math.min(6, m[1].length + 1)
      out.push({ t: /** @type {'h2'} */ (`h${level}`), c: inline(m[2]) })
      continue
    }
    if (RULE.test(line)) {
      end()
      out.push({ t: 'hr' })
      continue
    }
    if (QUOTE.test(line)) {
      end()
      const body = []
      while (i < lines.length && (m = QUOTE.exec(lines[i]))) {
        body.push(m[1])
        i++
      }
      i--
      out.push({ t: 'quote', c: parse(body.join('\n')) })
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
      if (!list) list = { t: kind, items: [] }
      list.items.push((bullet ?? number)[1])
      continue
    }
    if (list) {
      list.items[list.items.length - 1] += ` ${line.trim()}`
      continue
    }
    para.push(line.trim())
  }
  end()
  return out
}
