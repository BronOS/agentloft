// A mail's tree (sanitize.js) as text: what an agent gets, and the words of a link to look at. It is one walk over the tree the
// page is drawn from, so it says what the person sees.

const BLOCK = new Set(['p', 'div', 'ul', 'ol', 'pre', 'blockquote', 'table', 'tr', 'h3', 'h4', 'h5', 'h6', 'dl', 'dt', 'dd', 'details', 'hr'])

/** Around what is ours in the text until it is done. No text of a mail has these: `visible` takes them out. */
const OPEN = '\u0001'
const CLOSE = '\u0002'
const FOLDED = 'Quoted text, folded on the page:'
const FOLDED_END = 'End of the quoted text.'
/** The mail's own words where they look like our marks. */
const LIKE_OURS = /[[\uff3b\u3010\u3014\u27e6\u2772](?=\s*(?:quoted\s+text|end\s+of\s+the\s+quoted|picture\s*:))/gi

/**
 * What is seen as it is, and what is not said in brackets: a folded part, a picture's own words. The address behind a link stands
 * after it, a struck out text between `~~`. `bare`: the words of a link alone, as they stand. `quotes: false` leaves folded parts out
 * and says so.
 */
export function textOf(nodes, bare = false, { quotes = true } = {}) {
  const out = []
  /** `x`: whether line ends and spaces are `kept`, whether it is `struck` out. */
  const walk = (n, x) => {
    if (typeof n === 'string') return void out.push(x.kept ? n : n.replace(/\s+/g, ' '))
    if (n.t === 'br') return void out.push('\n')
    if (n.t === 'img') return void (n.a.alt && !n.a.small && out.push(bare ? ` ${n.a.alt} ` : `${OPEN}picture: ${n.a.alt}${CLOSE}`))
    if (n.t === 'details' && !bare) {
      out.push(`\n${OPEN}${FOLDED}${CLOSE}\n`)
      if (quotes) for (const c of n.c) walk(c, { ...x, struck: false })
      out.push(quotes ? `\n${OPEN}${FOLDED_END}${CLOSE}\n` : '\n(left out here: too long)\n')
      return
    }
    const s = n.s ?? {}
    const cell = n.t === 'td' || n.t === 'th'
    const lines = !/^inline/.test(s.display ?? '') && (BLOCK.has(n.t) || s.display === 'block' || (bare && cell))
    const edge = lines ? (n.t === 'p' ? '\n\n' : '\n') : ''
    const inner = { ...x, kept: s['white-space'] ? s['white-space'] !== 'normal' : x.kept || n.t === 'pre' }
    const sign = n.t === 'li' && !bare ? (n.a?.sign ?? '') : ''
    if (n.t === 'li' && !bare) out.push(sign ? `\n${sign === '•' ? '-' : sign} ` : '\n')
    else out.push(edge || (cell ? ' ' : ''))
    const strikes = !bare && !x.struck && (n.t === 's' || /line-through/.test(s['text-decoration-line'] ?? ''))
    if (strikes) inner.struck = true
    const from = out.length
    for (const c of n.c ?? []) walk(c, inner)
    if (sign) {
      // Beside its sign, as on the page, also when they are in a block of their own. There is room for nine in each other.
      let words = ''
      for (const part of out.splice(from)) words += part
      out.push(words.trimStart())
    } else if (strikes || (n.t === 'a' && !bare)) {
      // No link is in a link, and nothing struck out in another: each text is taken out twice at most.
      let shown = ''
      for (const part of out.splice(from)) shown += part
      const words = shown.trim()
      if (strikes && words) shown = `${shown.slice(0, shown.indexOf(words))}~~${words}~~${shown.slice(shown.indexOf(words) + words.length)}`
      out.push(shown)
      if (n.t === 'a') {
        const { href } = n.a
        const short = (v) => v.replace(/^https?:\/\/(www\.)?|\/$/g, '')
        if (short(words) !== short(href)) out.push(` <${href.length > 200 ? `${href.slice(0, 200)}…` : href}>`)
      }
    }
    out.push(edge)
  }
  for (const n of nodes) walk(n, { kept: false, struck: false })
  const text = out
    .join('')
    .replace(/[^\S\n]+/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  return bare ? text : text.replace(LIKE_OURS, '(').replaceAll(OPEN, '[').replaceAll(CLOSE, ']')
}
