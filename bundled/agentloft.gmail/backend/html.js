// HTML text as a tree of elements and texts, with the implicit closes of HTML that mails rely on (an unclosed <p>, <li>, <td>).
// It need not agree with a browser: no browser ever reads this HTML. The page is built from what sanitize.js makes of the tree.
//
// What runs, loads, embeds or asks is dropped here with all inside it. `<style>` is dropped from the tree too, and its text is
// given apart, for css.js. Bounded: 2,000,000 characters, 200 levels, 100,000 nodes; what is over is said (`truncated`).

import { decode } from './entities.js'
import { Work } from './work.js'

export const MAX_INPUT = 2_000_000
export const MAX_DEPTH = 200
const MAX_NODES = 100_000
const MAX_ATTRS = 100

/** Dropped with everything inside them: a raw-text one by the tokenizer, another by the tree up to its end tag. */
const DROP = new Set([
  'script', 'style', 'template', 'iframe', 'frame', 'frameset', 'object', 'embed', 'applet', 'param', 'noscript', 'noembed',
  'noframes', 'svg', 'math', 'input', 'button', 'select', 'textarea', 'datalist', 'output', 'meter',
  'progress', 'canvas', 'video', 'audio', 'source', 'track', 'map', 'area', 'link', 'meta', 'base', 'title', 'head', 'portal',
  'slot', 'dialog', 'xmp', 'plaintext', 'marquee', 'colgroup', 'col', 'basefont', 'bgsound', 'keygen', 'image',
])
/** Up to `</name` all is text in HTML. `plaintext` runs to the end. */
const RAW_TEXT = new Set(['script', 'style', 'xmp', 'iframe', 'noembed', 'noframes', 'noscript', 'title', 'textarea'])
const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr', 'keygen', 'basefont', 'bgsound', 'frame', 'image'])
/** One of these closes an open <p>, within a table cell. */
const CLOSES_P = new Set([
  'address', 'article', 'aside', 'blockquote', 'center', 'details', 'dialog', 'dir', 'div', 'dl', 'fieldset', 'figcaption', 'figure',
  'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hr', 'main', 'menu', 'nav', 'ol', 'p', 'pre', 'section', 'summary',
  'table', 'ul', 'listing', 'plaintext', 'xmp', 'li', 'dd', 'dt',
])
const SCOPE = new Set(['td', 'th', 'table', 'caption', 'html', 'template', 'object', 'marquee', 'applet', 'button'])
const IN_HEAD = new Set(['meta', 'link', 'style', 'script', 'title', 'base', 'noscript', 'template', 'basefont', 'bgsound', 'head'])

// ---- tokenizer ----

const isAlpha = (c) => (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z')
const isSpace = (c) => c === ' ' || c === '\n' || c === '\t' || c === '\r' || c === '\f'

/**
 * Tokens of an HTML string, in order: `{ type: 'text', text }` (entities not decoded yet),
 * `{ type: 'start', name, attrs: Map, selfClosing }`, `{ type: 'end', name }`, and `{ type: 'raw',
 * name, text }` for a raw-text element's content. Comments, doctypes, CDATA and processing
 * instructions produce nothing (Outlook's conditional comments carry markup that must not show).
 * Linear in the input: every step moves forward.
 */
export function tokenize(s) {
  const out = []
  const n = s.length
  let i = 0
  /** The first of `what` from `at` on. Asked with places that only grow, it looks at each place once, also when there is none. */
  const finder = (what) => {
    let found = 0
    return (at) => {
      if (found !== -1 && found < at) found = s.indexOf(what, at)
      return found
    }
  }
  const commentEnd = finder('-->')
  const oddCommentEnd = finder('--!>')
  const text = (t) => {
    if (t) out.push({ type: 'text', text: t })
  }
  while (i < n) {
    const lt = s.indexOf('<', i)
    if (lt < 0) {
      text(s.slice(i))
      break
    }
    if (lt > i) text(s.slice(i, lt))
    i = lt
    const c = s[i + 1]
    if (c === '!') {
      if (s.startsWith('<!--', i)) {
        // `<!-->` and `<!--->` end at once (HTML's abrupt-closing comment); else `-->` or `--!>`.
        if (s.startsWith('<!-->', i)) {
          i += 5
          continue
        }
        if (s.startsWith('<!--->', i)) {
          i += 6
          continue
        }
        const a = commentEnd(i + 4)
        const b = oddCommentEnd(i + 4)
        if (a < 0 && b < 0) {
          i = n // an unclosed comment runs to the end
        } else if (b >= 0 && (a < 0 || b < a)) i = b + 4
        else i = a + 3
        continue
      }
      // A doctype, CDATA (a bogus comment in HTML content) or another bogus comment: up to `>`.
      const gt = s.indexOf('>', i + 2)
      i = gt < 0 ? n : gt + 1
      continue
    }
    if (c === '?') {
      const gt = s.indexOf('>', i + 2)
      i = gt < 0 ? n : gt + 1
      continue
    }
    if (c === '/') {
      if (isAlpha(s[i + 2] || '')) {
        let j = i + 2
        while (j < n && !isSpace(s[j]) && s[j] !== '/' && s[j] !== '>') j++
        const name = s.slice(i + 2, j).toLowerCase()
        // An end tag's attributes are parsed (a quoted `>` does not end it) and thrown away.
        const r = attributes(s, j)
        if (!r) break // EOF inside the tag: HTML drops it
        out.push({ type: 'end', name })
        i = r.end
        continue
      }
      if (s[i + 2] === '>') {
        i += 3
        continue
      }
      if (i + 2 >= n) {
        text('</')
        break
      }
      const gt = s.indexOf('>', i + 2)
      i = gt < 0 ? n : gt + 1
      continue
    }
    if (isAlpha(c || '')) {
      let j = i + 1
      while (j < n && !isSpace(s[j]) && s[j] !== '/' && s[j] !== '>') j++
      const name = s.slice(i + 1, j).toLowerCase()
      const r = attributes(s, j)
      if (!r) break
      out.push({ type: 'start', name, attrs: r.attrs, selfClosing: r.selfClosing })
      i = r.end
      if (name === 'plaintext') {
        out.push({ type: 'raw', name, text: s.slice(i) })
        i = n
      } else if (RAW_TEXT.has(name)) {
        const close = findRawEnd(s, i, name)
        out.push({ type: 'raw', name, text: s.slice(i, close < 0 ? n : close) })
        if (close < 0) {
          i = n
        } else {
          out.push({ type: 'end', name })
          const gt = s.indexOf('>', close)
          i = gt < 0 ? n : gt + 1
        }
      }
      continue
    }
    // `<` not starting a tag (`a < b`, `<3`): text.
    text('<')
    i += 1
  }
  return out
}

/** Where `</name` (any case, then a space, `/` or `>`) starts at or after `from`, or -1. */
function findRawEnd(s, from, name) {
  let at = from
  for (;;) {
    const k = s.indexOf('</', at)
    if (k < 0) return -1
    const after = s[k + 2 + name.length]
    if (s.slice(k + 2, k + 2 + name.length).toLowerCase() === name && (after === undefined || isSpace(after) || after === '/' || after === '>')) return k
    at = k + 2
  }
}

/**
 * The attributes of a tag from `i` (just past its name) to its `>`: `{ attrs, selfClosing, end }`,
 * or null when the input ends inside the tag. Names are lower-cased; a repeated name keeps the first
 * value (as browsers do); values are raw (entities decoded later).
 */
function attributes(s, i) {
  const n = s.length
  const attrs = new Map()
  let selfClosing = false
  for (;;) {
    while (i < n && (isSpace(s[i]) || s[i] === '/')) {
      selfClosing = s[i] === '/'
      i++
    }
    if (i >= n) return null
    if (s[i] === '>') return { attrs, selfClosing, end: i + 1 }
    selfClosing = false
    // A name: anything up to a space, `/`, `>` or `=` (a leading `=` belongs to the name).
    let j = i + 1
    while (j < n && !isSpace(s[j]) && s[j] !== '/' && s[j] !== '>' && s[j] !== '=') j++
    const name = s.slice(i, j).toLowerCase()
    i = j
    while (i < n && isSpace(s[i])) i++
    let value = ''
    if (s[i] === '=') {
      i++
      while (i < n && isSpace(s[i])) i++
      const q = s[i]
      if (q === '"' || q === "'") {
        const e = s.indexOf(q, i + 1)
        if (e < 0) return null
        value = s.slice(i + 1, e)
        i = e + 1
      } else {
        let k = i
        while (k < n && !isSpace(s[k]) && s[k] !== '>') k++
        value = s.slice(i, k)
        i = k
      }
    }
    if (name && !attrs.has(name) && attrs.size < MAX_ATTRS) attrs.set(name, value)
  }
}

// ---- tree ----

function el(name, attrs, parent) {
  return { name, attrs: attrs || new Map(), children: [], parent }
}

/**
 * The document tree of an HTML string: elements `{ name, attrs, children, parent }` and text
 * `{ text }` (decoded). Dropped elements never enter it. Implicit closes as HTML does them for the
 * cases mail relies on (an unclosed <p>, <li>, <td>, <tr>, a link inside a link).
 * @param {string} html @param {Work} work counts the looks up the open elements, up to 200 for a tag
 */
export function parse(html, work = new Work()) {
  let s = String(html ?? '')
  // Wherever they are: most are in the head, which is dropped.
  const styles = []
  let forScreens = true
  let truncated = false
  if (s.length > MAX_INPUT) {
    s = s.slice(0, MAX_INPUT)
    truncated = true
  }
  // NUL is never a character in an HTML document (browsers drop it or make it U+FFFD).
  s = s.replaceAll('\0', '\ufffd')
  const root = el('#root', null, null)
  const stack = [root]
  let nodes = 0
  let skip = null // { name, depth } while inside a dropped element that is not raw text
  const top = () => stack[stack.length - 1]
  const has = (name, stopAt) => {
    let k = stack.length - 1
    while (k > 0 && stack[k].name !== name && !stopAt?.has(stack[k].name)) k--
    work.take(stack.length - k)
    return k > 0 && stack[k].name === name ? k : -1
  }
  const closeTo = (k) => {
    if (k > 0) stack.length = k
  }
  for (const t of tokenize(s)) {
    if (t.type === 'start' && t.name === 'style') forScreens = /^\s*((only\s+)?screen|all)?\s*$/i.test(t.attrs.get('media') ?? '')
    if (t.type === 'raw' && t.name === 'style' && forScreens) styles.push(t.text)
    if (skip) {
      // A <head> left open ends where the body starts, as browsers end it: at <body> or at the first
      // tag that cannot be in a head. Without this, a mail with an unclosed head would show nothing.
      if (skip.name === 'head' && t.type === 'start' && !IN_HEAD.has(t.name)) skip = null
      else {
        if (t.type === 'start' && t.name === skip.name && !t.selfClosing) skip.depth++
        else if (t.type === 'end' && t.name === skip.name && --skip.depth === 0) skip = null
        continue
      }
    }
    if (t.type === 'text') {
      if (nodes++ > MAX_NODES) {
        truncated = true
        continue
      }
      const parent = top()
      const last = parent.children[parent.children.length - 1]
      const decoded = decode(t.text)
      if (last && last.text !== undefined) last.text += decoded
      else parent.children.push({ text: decoded })
      continue
    }
    if (t.type === 'raw') continue // the content of a dropped raw-text element
    if (t.type === 'end') {
      if (t.name === 'br') {
        top().children.push(el('br', null, top()))
        continue
      }
      // An end tag closes its element only within the same table cell (a stray </div> in a cell does
      // not end the table around it, as in a browser).
      const k = has(t.name, SCOPE.has(t.name) ? null : SCOPE)
      if (k > 0) closeTo(k)
      continue
    }
    // A start tag.
    const name = t.name
    // A bare <option> outside a <select> (whose content is dropped anyway) is only its text: its end
    // tag is often left out, and skipping to it would swallow the rest of the mail.
    if (name === 'option' || name === 'optgroup') continue
    if (DROP.has(name)) {
      if (!VOID.has(name) && !RAW_TEXT.has(name) && !t.selfClosing && name !== 'plaintext') skip = { name, depth: 1 }
      continue
    }
    // Past the node cap the rest of the mail is left out and said to be.
    if (nodes++ > MAX_NODES) {
      truncated = true
      continue
    }
    // Implicit closes.
    if (CLOSES_P.has(name)) {
      const k = has('p', SCOPE)
      if (k > 0) closeTo(k)
    }
    if (name === 'li') {
      const k = has('li', new Set(['ul', 'ol', ...SCOPE]))
      if (k > 0) closeTo(k)
    } else if (name === 'dt' || name === 'dd') {
      const k = Math.max(has('dt', new Set(['dl', ...SCOPE])), has('dd', new Set(['dl', ...SCOPE])))
      if (k > 0) closeTo(k)
    } else if (name === 'td' || name === 'th') {
      const k = Math.max(has('td', new Set(['tr', 'table'])), has('th', new Set(['tr', 'table'])))
      if (k > 0) closeTo(k)
    } else if (name === 'tr') {
      const stop = new Set(['table', 'tbody', 'thead', 'tfoot'])
      const k = Math.max(has('tr', stop), has('td', stop), has('th', stop))
      if (k > 0) closeTo(k)
    } else if (name === 'tbody' || name === 'thead' || name === 'tfoot') {
      const stop = new Set(['table'])
      const k = Math.max(has('tbody', stop), has('thead', stop), has('tfoot', stop))
      if (k > 0) closeTo(k)
    } else if (name === 'a') {
      const k = has('a')
      if (k > 0) closeTo(k)
    } else if (/^h[1-6]$/.test(name) && /^h[1-6]$/.test(top().name)) {
      stack.pop()
    }
    const node = el(name, t.attrs, top())
    top().children.push(node)
    // Deeper than MAX_DEPTH: the element is kept (empty) but not entered, so its text lands in the
    // parent; the walk below never recurses past this depth.
    if (!VOID.has(name) && !t.selfClosing && stack.length < MAX_DEPTH) stack.push(node)
    else if (!VOID.has(name) && !t.selfClosing) node.flattened = true
  }
  return { root, truncated, styles }
}

/** Lines of the words alone: no looks, no sheet, so also what a sheet would hide. One pass over the tokens. */
export function wordsOf(html) {
  let out = ''
  let skip = null
  for (const t of tokenize(String(html ?? '').slice(0, MAX_INPUT))) {
    if (skip && !(skip.name === 'head' && t.type === 'start' && !IN_HEAD.has(t.name))) {
      if (t.name === skip.name && t.type !== 'raw' && !t.selfClosing) skip.depth += t.type === 'start' ? 1 : -1
      if (skip.depth === 0) skip = null
      continue
    }
    skip = null
    if (t.type === 'text') out += decode(t.text).replace(/[ \t\r\n]+/g, ' ')
    else if (t.type === 'start' && DROP.has(t.name)) {
      if (!VOID.has(t.name) && !RAW_TEXT.has(t.name) && !t.selfClosing) skip = { name: t.name, depth: 1 }
    } else if (t.name === 'td' || t.name === 'th') out += ' '
    else if (t.name === 'p') out += '\n\n'
    else if (t.name === 'br' ? t.type === 'start' : t.name === 'tr' || CLOSES_P.has(t.name)) out += '\n'
  }
  return out.replace(/[^\S\n]+/g, ' ').replace(/ ?\n ?/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
}
