// A mail's HTML as the tree the page is drawn from, and that tree as text for an agent.
//
// Anyone can send the person a mail, so nothing of it is passed on as it came. The tree holds only elements of TAGS, each with
// `s` (properties and values that css.js wrote anew) and `a` (a few attributes made here): { t, s?, a?, c? }, and texts as strings.
// There is no class, id, title, handler, sheet or address in it but a link's `href`, http or https; a picture is a number. The
// page (views/mail/draw.js) makes its elements from this one by one and checks each once more.
//
// - What the mail hides (`display: none`, no size, letters of 3 px and less) is taken out. What it only makes hard to see is made
//   plain: a colour too close to the one behind it is another, small letters are 9 px, a place far outside is no place here. So
//   what is in the tree can be seen on the page, but for what is folded there, and `textOf` marks that. An agent gets
//   `textOf` of the same tree: nothing goes along that the person had no way to see.
// - Characters that draw nothing or turn the text around are taken out of every text.
// - Older mail quoted in this one is folded. A link that reads as another address says where it goes (`goes`).
// - A picture of up to 3 px is a tracker, and dropped.

import { cascade, contrast, over, rgbOf, styleOf } from './css.js'
import { decode } from './entities.js'
import { parse } from './html.js'

/** Elements the page may be asked for. */
export const TAGS = new Set(
  'p div span br hr ul ol li pre code blockquote table thead tbody tr th td caption a img strong em s u sub sup h3 h4 h5 h6 dl dt dd details'.split(' '),
)
const RENAME = {
  b: 'strong', i: 'em', strike: 's', del: 's', ins: 'u', tt: 'code', kbd: 'code', samp: 'code', var: 'em', cite: 'em', dfn: 'em',
  mark: 'strong', center: 'div', section: 'div', article: 'div', header: 'div', footer: 'div', main: 'div', nav: 'div', aside: 'div',
  address: 'div', tfoot: 'tbody', listing: 'pre', body: 'div', details: 'div', summary: 'div', figure: 'div', figcaption: 'div',
  fieldset: 'div', legend: 'div', hgroup: 'div', dir: 'ul', menu: 'ul', font: 'span', small: 'span', big: 'span', label: 'span',
}
const TABLE = new Set(['table', 'thead', 'tbody', 'tr', 'th', 'td', 'caption'])
const INLINE = new Set(['span', 'a', 'strong', 'em', 's', 'u', 'sub', 'sup', 'code'])
/** A mail's own headings are below the page's, which has two levels. Their sizes stay. */
const HEADINGS = { h1: 28, h2: 21, h3: 16.5, h4: 14, h5: 12, h6: 11 }

/** Of one mail: more is cut, and said. */
const MAX_OUT = 20_000
const MAX_HREF = 2_048
const MAX_PICTURES = 200
const MAX_DATA_PICTURE = 7_000_000
/** Letters up to this size are not there to be read. */
const HIDDEN_SIZE = 3
const SMALLEST = 9
/** How far a mail may push its text to the side, and what of its height may be empty, in px. */
const MAX_SIDE = 240
const MAX_EMPTY = 6_000
const MAX_BLANK = 6
export const TEXT_SIZE = 14
const INK = '#202124'
const PAPER = '#ffffff'
/** What views/mail/mail.css gives a link on the white sheet. */
const LINK_INK = '#0b57d0'

/** Without what draws nothing or turns the text around; a joiner stays between two letters or emoji. */
export function visible(text) {
  return text
    .toWellFormed()
    .replace(/(?![\t\n])\p{Cc}/gu, '')
    .replace(/(?<![^\s\p{Cf}])[\u200c\u200d]|[\u200c\u200d](?![^\s\p{Cf}])/gu, '')
    .replace(/(?![\u200c\u200d])[\p{Cf}\u034f\u115f\u1160\u17b4\u17b5\u180b-\u180f\u2800\u3164\uffa0\ufe00-\ufe0d\u{e0100}-\u{e01ef}]/gu, '')
    .replace(/([\ufe0e\ufe0f])[\ufe0e\ufe0f]+/g, '$1')
}

/** An http(s) or mailto address as the browser would read it, or null: no `javascript:`, no user in front of the host. */
export function safeHref(raw) {
  if (typeof raw !== 'string') return null
  const v = raw.trim()
  if (!v || v.length > MAX_HREF || /[\p{C}\p{DI}]/u.test(v)) return null
  let u
  try {
    u = new URL(v)
  } catch {
    return null
  }
  if (u.protocol === 'mailto:') return u.href
  return (u.protocol === 'http:' || u.protocol === 'https:') && !u.username && !u.password && u.href.length <= MAX_HREF ? u.href : null
}

/** A Content-ID as it is looked up: no brackets, no %40, lower case. */
export function cidKey(raw) {
  let s = String(raw ?? '').trim()
  try {
    s = decodeURIComponent(s)
  } catch {
    // A stray % stays as it is written.
  }
  s = s.replace(/^<|>$/g, '').trim().toLowerCase()
  return s && s.length <= 500 ? s : null
}

/** An attribute as text. Some senders escape twice: `&amp;#x2192;` is meant as an arrow. */
export function attrText(value) {
  const once = decode(value ?? '')
  return /&(?:#x[0-9a-f]{1,8}|#\d{1,10}|[a-z][a-z0-9]{1,31});/i.test(once) ? decode(once) : once
}
const line = (text, max) => visible(text).replace(/\s+/g, ' ').trim().slice(0, max).toWellFormed()

const attr = (n, name) => decode(n.attrs.get(name) ?? '').trim()
const classes = (n) => attr(n, 'class').toLowerCase().split(/\s+/)

/** Quoted mail, as Gmail, Yahoo, Proton and Apple Mail mark it. */
const isQuote = (n) =>
  classes(n).some((c) => ['gmail_quote', 'gmail_quote_container', 'yahoo_quoted', 'protonmail_quote'].includes(c)) ||
  (n.name === 'blockquote' && attr(n, 'type').toLowerCase() === 'cite')
/** Outlook's: this element and all after it beside it. */
const startsQuote = (n) => n.attrs && ['divrplyfwdmsg', 'appendonsend', 'mail-editor-reference-message-container'].includes(attr(n, 'id').toLowerCase())

/** Whether a table is there for the layout: it has one column, or a table in it, or says so. */
function isLayout(table) {
  if (['presentation', 'none'].includes(attr(table, 'role').toLowerCase())) return true
  let widest = 0
  const walk = (n) => {
    for (const c of n.children ?? []) {
      if (c.name === 'table') return true
      if (c.name === 'tr') widest = Math.max(widest, c.children.filter((x) => x.name === 'td' || x.name === 'th').length)
      if (walk(c)) return true
    }
    return false
  }
  return walk(table) || widest < 2
}

const LOGO = /(?:^|[^a-z])(?:logo|avatar|icon|badge|spacer|divider|arrow)(?:[^a-z]|$)/i
const FONTS = { 1: '10px', 2: '13px', 3: '16px', 4: '18px', 5: '24px', 6: '32px', 7: '48px' }
const whole = (v, max) => (/^\d{1,5}$/.test(v) && Number(v) >= 1 ? Math.min(Number(v), max) : undefined)
const length = (v) => (/^\d{1,5}(\.\d+)?$/.test(v) ? `${v}px` : v)

/** What the older attributes say, as the CSS they stand for. A sheet and a style win over them. */
function presentation(n, x) {
  const out = []
  const say = (name, value) => value && out.push({ name, value: value.toLowerCase() })
  const cell = n.name === 'td' || n.name === 'th'
  say('background-color', attr(n, 'bgcolor').replace(/^(?=[0-9a-f]{6}$)/i, '#'))
  if (n.name === 'font') {
    say('color', attr(n, 'color').replace(/^(?=[0-9a-f]{6}$)/i, '#'))
    say('font-family', attr(n, 'face'))
    say('font-size', FONTS[attr(n, 'size')])
  }
  if (n.name === 'small') say('font-size', 'smaller')
  if (n.name === 'big') say('font-size', 'larger')
  if (n.name === 'center') say('text-align', 'center')
  const align = attr(n, 'align')
  if (n.name === 'table') {
    if (/^center$/i.test(align)) say('margin', '0 auto')
    if (Number(attr(n, 'border')) > 0) say('border', '1px solid #808080')
    if (/^\d{1,2}$/.test(attr(n, 'cellspacing'))) say('border-spacing', `${attr(n, 'cellspacing')}px`)
  } else if (n.name !== 'img') say('text-align', align)
  if (cell || n.name === 'tr') say('vertical-align', attr(n, 'valign'))
  if (cell && x.pad) say('padding', x.pad)
  if (cell && x.lined) say('border', '1px solid #808080')
  if (cell || n.name === 'table') {
    say('width', length(attr(n, 'width')))
    say('height', length(attr(n, 'height')))
  }
  return out
}

const isGrey = (colour) => {
  const v = rgbOf(colour)
  return Math.max(...v) - Math.min(...v) <= 40
}

/**
 * @param {string} html the text/html part
 * @param {{ cid?: (key: string) => string | null, mark?: string }} [o] `cid`: the picture of the mail's own for a Content-ID, by a
 *   name of ours; `mark`: what the pictures' numbers begin with
 * @returns {{ tree: any[], paper: boolean, cut: boolean, pictures: { id: string, web?: string, own?: string, data?: string }[] }}
 *   `paper`: the mail has colours of its own, which need the white sheet they were made for; `pictures` by the number in the tree
 */
export function sanitize(html, { cid = () => null, mark = 'p' } = {}) {
  const { root, truncated, styles } = parse(html)
  const declared = cascade(styles)
  let left = MAX_OUT
  let cut = truncated
  let empty = MAX_EMPTY
  let blank = 0
  let paper = false
  let designed = false
  const pictures = new Map()

  const top = { em: TEXT_SIZE, size: TEXT_SIZE, ink: INK, colour: INK, back: PAPER, side: 0, folded: false, link: false }
  const tree = children(root, top)
  if (!paper && !(designed && pictures.size)) plain(tree)
  else paper = true
  return { tree, paper, cut, pictures: [...pictures.values()] }

  function children(n, x) {
    const kids = n.children
    const at = x.folded ? -1 : kids.findIndex(startsQuote)
    if (at < 0) return kids.flatMap((k) => one(k, x))
    // The line that Outlook draws above goes with it.
    const rule = kids.findLastIndex((k, i) => i < at && (k.name || k.text.trim()))
    const from = kids[rule]?.name === 'hr' ? rule : at
    const before = kids.slice(0, from).flatMap((k) => one(k, x))
    return [...before, ...fold(kids.slice(from).flatMap((k) => one(k, { ...x, folded: true })))]
  }

  function fold(c) {
    return says(c) ? [{ t: 'details', c }] : []
  }

  function one(n, x) {
    if (n.text !== undefined) return textNode(n.text, x)
    if (n.name === 'wbr') return []
    if (left <= 0) {
      cut = true
      return []
    }
    const { style, size, colour, back, hides } = styleOf([...presentation(n, x), ...heading(n), ...declared(n)], x.em)
    if (hides || n.attrs.has('hidden')) return []
    if (n.name === 'br') return ++blank > MAX_BLANK ? [] : (left--, [{ t: 'br' }])
    if (n.name === 'img') return picture(n, x)
    if (n.name === 'hr') return (left--, [{ t: 'hr' }])

    const name = HEADINGS[n.name] ? `h${Math.min(6, Number(n.name[1]) + 2)}` : (RENAME[n.name] ?? n.name)
    const known = TAGS.has(name)
    const inner = { ...x, em: size, link: x.link || name === 'a' }
    const s = known ? { ...style } : {}
    if (colour && colour.alpha >= 0.1) inner.colour = over(colour, x.back)
    if (back && back.alpha >= 0.05) {
      inner.back = over(back, x.back)
      if (inner.back !== x.back) s['background-color'] = inner.back
    }
    // Too close to what is behind it, a text would be there for an agent and not for the person.
    const ink = contrast(inner.colour, inner.back) >= 2 ? inner.colour : contrast(INK, inner.back) >= 4 ? INK : PAPER
    if (ink !== x.ink || (name === 'a' && contrast(LINK_INK, inner.back) < 3)) {
      s.color = ink
      inner.ink = ink
    }
    // One long line, or words after a thousand blanks, would be out of sight.
    if (s['white-space'] === 'pre') s['white-space'] = 'pre-wrap'
    if (Math.max(size, SMALLEST) !== x.size && size > HIDDEN_SIZE) {
      inner.size = Math.max(size, SMALLEST)
      s['font-size'] = `${Math.round(inner.size * 10) / 10}px`
    }
    if (!isGrey(inner.back) || Math.min(...rgbOf(inner.back)) < 0xf4 || (name !== 'a' && !x.link && !isGrey(ink))) paper = true
    within(s, name, inner)

    const a = {}
    if (/^(rtl|ltr|auto)$/i.test(attr(n, 'dir'))) a.dir = attr(n, 'dir').toLowerCase()
    if (name === 'td' || name === 'th') for (const k of ['colspan', 'rowspan']) if (whole(attr(n, k), 100) > 1) a[k] = whole(attr(n, k), 100)
    if (name === 'ol' && whole(attr(n, 'start'), 99_999)) a.start = whole(attr(n, 'start'), 99_999)
    if (name === 'table') {
      const pad = attr(n, 'cellpadding')
      Object.assign(inner, { pad: /^\d{1,3}$/.test(pad) ? `${pad}px` : undefined, lined: Number(attr(n, 'border')) > 0 })
      if (isLayout(n)) a.role = 'presentation'
      if (a.role && (s.width || attr(n, 'width'))) designed = true
    }
    const href = name === 'a' && !x.link ? safeHref(attr(n, 'href')) : null
    inner.link = x.link || Boolean(href)

    if (known && !INLINE.has(name)) left--
    const quote = !x.folded && isQuote(n)
    const c = children(n, quote ? { ...inner, folded: true } : inner)
    if (!known) return c
    if (href) {
      if (!says(c)) return []
      const goes = elsewhere(href, textOf(c, true))
      if (href.startsWith('mailto:')) return goes ? [...c, ` (${goes})`] : c
      Object.assign(a, { href, ...(goes ? { goes } : {}) })
    } else if (name === 'a') return wrap('span', s, {}, c)
    // An empty element is a spacer. One with a colour or a line may be seen, and a cell holds the others in their places.
    if (!TABLE.has(name) && !says(c) && !isBlankLine(name, c) && !(s['background-color'] && s['min-height']) && !Object.keys(s).some((k) => k.startsWith('border-'))) return []
    if (name === 'table' && !says(c) && !s['background-color']) return []
    return quote ? fold([{ t: name, ...parts(s, a), c }]) : wrap(name, s, a, c)
  }

  /** An element, but for a span that says nothing about its text. */
  function wrap(t, s, a, c) {
    if (t === 'span' && !Object.keys(s).length && !Object.keys(a).length) return c
    if (INLINE.has(t)) left--
    return [{ t, ...parts(s, a), c }]
  }

  function parts(s, a) {
    return { ...(Object.keys(s).length ? { s } : {}), ...(Object.keys(a).length ? { a } : {}) }
  }

  function textNode(raw, x) {
    const text = visible(raw).replace(/(?:\n[^\S\n]*){7,}/g, '\n'.repeat(6))
    if (!text || x.em <= HIDDEN_SIZE) return []
    if (/[^\s\u00a0]/.test(text)) blank = 0
    else if (text.includes('\u00a0') && ++blank > MAX_BLANK) return []
    if (left-- <= 0) {
      cut = true
      return []
    }
    return [text]
  }

  /** Keeps what a mail puts around its text within bounds, for all of it together. */
  function within(s, name, x) {
    for (const k of ['padding-left', 'padding-right', 'margin-left', 'margin-right']) {
      if (!(parseFloat(s[k]) > 0)) continue
      x.side += parseFloat(s[k])
      if (x.side > MAX_SIDE) delete s[k]
    }
    if (s.height && !(TABLE.has(name))) {
      s['min-height'] = s.height
      delete s.height
    }
    for (const k of ['padding-top', 'padding-bottom', 'margin-top', 'margin-bottom', 'height', 'min-height']) {
      if (!(parseFloat(s[k]) > 0)) continue
      empty -= parseFloat(s[k])
      if (empty < 0) delete s[k]
    }
    if (TABLE.has(name)) delete s.display
  }

  function picture(n, x) {
    const alt = line(attrText(n.attrs.get('alt') || n.attrs.get('title') || ''), 300)
    const { style } = styleOf([{ name: 'width', value: length(attr(n, 'width')) }, ...declared(n)], x.em)
    const own = { w: whole(attr(n, 'width'), 1_200) ?? px(style.width), h: whole(attr(n, 'height'), 2_000) ?? px(style.height) }
    if (attr(n, 'width') === '0' || attr(n, 'height') === '0' || own.w <= 3 || own.h <= 3) return []
    const src = attr(n, 'src')
    const web = safeHref(src)
    // An arrow between two words, drawn as a picture.
    if (alt && alt.length <= 3 && !/[\p{L}\p{N}]/u.test(alt) && (own.w <= 48 || LOGO.test(src))) return [` ${alt} `]
    let found = null
    if (/^cid:/i.test(src)) found = { own: cid(cidKey(src.slice(4))) }
    else if (/^data:image\/(png|jpeg|jpg|gif|webp);base64,/i.test(src) && src.length <= MAX_DATA_PICTURE) found = { data: src.slice(src.indexOf(',') + 1) }
    else if (web && !web.startsWith('mailto:')) found = { web }
    const what = Object.values(found ?? {})[0]
    if (!what && !alt) return []
    blank = 0
    left--
    const a = { alt, ...(own.w ? { w: own.w } : {}), ...(own.h ? { h: own.h } : {}) }
    if (what && (pictures.has(what) || pictures.size < MAX_PICTURES)) {
      if (!pictures.has(what)) pictures.set(what, { id: `${mark}${pictures.size + 1}`, ...found })
      a.p = pictures.get(what).id
    }
    return [{ t: 'img', a }]
  }
}

const px = (v) => (/px$/.test(v ?? '') ? Math.round(parseFloat(v)) : undefined)
const heading = (n) => (HEADINGS[n.name] ? [{ name: 'font-size', value: `${HEADINGS[n.name]}px` }] : [])

/** Whether there is anything to see in it. */
const says = (nodes) => nodes.some((n) => (typeof n === 'string' ? /\S/.test(n) : n.t === 'img' || n.t === 'hr' || says(n.c ?? [])))

/** An empty line, as Gmail (`<div><br></div>`) and Outlook (`<p>&nbsp;</p>`) write it. */
const isBlankLine = (name, c) => (name === 'p' || name === 'div') && c.some((n) => (typeof n === 'string' ? n.includes('\u00a0') : n.t === 'br' || isBlankLine(n.t, n.c ?? [])))

/** Without the mail's colours: the page's own fit its theme. */
function plain(nodes) {
  for (const n of nodes) {
    if (typeof n === 'string') continue
    if (n.s) {
      delete n.s.color
      delete n.s['background-color']
    }
    plain(n.c ?? [])
  }
}

const HOSTS = /(?:[\p{L}\p{N}](?:[\p{L}\p{N}-]{0,62})\.){1,8}[\p{L}][\p{L}\p{N}-]{1,30}/gu
const base = (host) => host.toLowerCase().replace(/^www\./, '')

/** Where a link goes, when its text names another address or the address has letters that may pass for others. */
function elsewhere(href, text) {
  if (href.startsWith('mailto:')) {
    let to = href.slice(7).split('?')[0]
    try {
      to = decodeURIComponent(to)
    } catch {
      // As it is written.
    }
    to = line(to, 254)
    return !to || text.toLowerCase().includes(to.toLowerCase()) ? null : to
  }
  const host = base(new URL(href).hostname)
  const named = (text.match(HOSTS) ?? []).map(base)
  const other = named.some((h) => h !== host && !host.endsWith(`.${h}`))
  return other || /(^|\.)xn--/.test(host) ? host : null
}

// ---- plain text as the same tree -----------------------------------------------------------------------------------------

const LINK = /https?:\/\/[^\s<>"'\p{C}]+[^\s<>"'.,;:!?)\]\p{C}]/gu

/** A line of text with its addresses as links. */
export function linked(text) {
  const out = []
  let at = 0
  for (const m of text.matchAll(LINK)) {
    const href = safeHref(m[0])
    if (!href) continue
    if (m.index > at) out.push(text.slice(at, m.index))
    const goes = elsewhere(href, m[0])
    out.push({ t: 'a', a: { href, ...(goes ? { goes } : {}) }, c: [m[0]] })
    at = m.index + m[0].length
  }
  if (at < text.length) out.push(text.slice(at))
  return out
}

const paragraphs = (text) =>
  text
    .split(/\n[ \t]*(?:\n[ \t]*)+/)
    .map((p) => p.replace(/^\n+/, '').trimEnd())
    .filter((p) => p.trim())
    .map((p) => ({ t: 'p', s: { 'white-space': 'pre-wrap' }, c: linked(p) }))

/** A plain text mail. The older mail at its end (`>` lines, "On … wrote:", Outlook's line) is folded. */
export function plainTree(raw) {
  const text = visible(raw.slice(0, 1_000_000).replace(/\r\n?/g, '\n'))
  const lines = text.split('\n')
  let from = -1
  for (let k = lines.length - 1; k >= 0 && (!lines[k].trim() || /^\s*>/.test(lines[k])); k--) if (lines[k].trim()) from = k
  if (from > 0) {
    // "On Mon, Ann <ann@…> wrote:", which may be broken in two.
    let k = from - 1
    while (k >= 0 && !lines[k].trim()) k--
    if (k >= 0 && lines[k].length < 500 && /(wrote|schrieb|a écrit|escribió|пишет|написал\(?а?\)?)\s*:\s*$/i.test(lines[k])) {
      from = k > 0 && /^on\s/i.test(lines[k - 1]) && !/^on\s/i.test(lines[k]) ? k - 1 : k
    }
  }
  const outlook = lines.findIndex((l) => l.length < 200 && /^\s*-{2,20}\s*(original message|forwarded message)\s*-{2,20}\s*$/i.test(l))
  if (outlook >= 0 && (from < 0 || outlook < from)) from = outlook
  if (from <= 0 || !lines.slice(0, from).some((l) => l.trim())) return cap(paragraphs(text))
  const rest = lines.slice(from)
  let first = rest.findIndex((l) => /^\s*>/.test(l))
  if (first < 0) first = 1
  const quoted = paragraphs(rest.slice(first).map((l) => l.replace(/^\s*> ?/, '')).join('\n'))
  const c = [...paragraphs(rest.slice(0, first).join('\n')), ...(quoted.length ? [{ t: 'blockquote', c: quoted }] : [])]
  return cap([...paragraphs(lines.slice(0, from).join('\n')), ...(c.length ? [{ t: 'details', c }] : [])])
}
const cap = (tree) => ({ tree: tree.slice(0, 5_000), cut: tree.length > 5_000 })

// ---- the tree as text ----------------------------------------------------------------------------------------------------

const BLOCK = new Set(['p', 'div', 'ul', 'ol', 'pre', 'blockquote', 'table', 'tr', 'h3', 'h4', 'h5', 'h6', 'dl', 'dt', 'dd', 'caption', 'details', 'hr'])
export const FOLDED = '[Quoted text, folded on the page:]'
export const FOLDED_END = '[End of the quoted text.]'

/**
 * A tree as an agent gets it: what is seen as it is, and what is not said in brackets: a folded part, a picture's own words, the
 * address behind a link. `bare`: only the words, to look at them. `quotes: false` leaves folded parts out and says so.
 */
export function textOf(nodes, bare = false, { quotes = true } = {}) {
  const out = []
  const walk = (n, kept) => {
    if (typeof n === 'string') return void out.push(kept ? n : n.replace(/\s+/g, ' '))
    if (n.t === 'br') return void out.push('\n')
    if (n.t === 'img') return void (bare ? out.push(` ${n.a.alt} `) : n.a.alt && out.push(`[picture: ${n.a.alt}]`))
    if (n.t === 'details' && !bare) {
      out.push(`\n${FOLDED}\n`)
      if (quotes) for (const c of n.c) walk(c, kept)
      out.push(quotes ? `\n${FOLDED_END}\n` : '\n(left out here: too long)\n')
      return
    }
    const block = BLOCK.has(n.t)
    if (n.t === 'li') out.push('\n- ')
    else if (block) out.push(n.t === 'p' ? '\n\n' : '\n')
    else if (n.t === 'td' || n.t === 'th') out.push(' ')
    const from = out.length
    const keeps = kept || n.t === 'pre' || /^pre/.test(n.s?.['white-space'] ?? '')
    for (const c of n.c ?? []) walk(c, keeps)
    if (n.t === 'a' && !bare) {
      const { href } = n.a
      const shown = out.slice(from).join('').trim()
      const short = (v) => v.replace(/^https?:\/\/(www\.)?|\/$/g, '')
      if (short(shown) !== short(href)) out.push(` <${href.length > 200 ? `${href.slice(0, 200)}…` : href}>`)
    }
    if (block) out.push(n.t === 'p' ? '\n\n' : '\n')
  }
  for (const n of nodes) walk(n, false)
  return out
    .join('')
    .replace(/[^\S\n]+/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}
