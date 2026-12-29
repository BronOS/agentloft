// A message's tree (backend/sanitize.js) as elements, made one by one. The tree is clean when it comes. This looks at it once more
// and takes only what is listed here, so that a slip there is not a hole here: no other element, no attribute as it was sent, no
// style with an address, and never a text as HTML.

const TAGS = new Set(
  'p div span br hr ul ol li pre code blockquote table tbody tr th td a img strong em s u sub sup h3 h4 h5 h6 dl dt dd details'.split(' '),
)
const LENGTH = '-?[0-9.]{1,8}px'
const RULES = Object.entries({
  '(background-)?color': '#[0-9a-f]{6}',
  'font-size|letter-spacing|height|min-height|border-spacing': LENGTH,
  '(padding|margin)-(top|right|bottom|left)': `[0-9.]{1,8}px|auto`,
  width: `[0-9.]{1,8}(px|%)`,
  'border-radius': `[0-9.]{1,8}(px|%)`,
  'border-(top|right|bottom|left)': '[0-9.]{1,8}px (solid|dashed|dotted|double) #[0-9a-f]{6}',
  'line-height': '[0-9.]{1,6}',
  'font-family': 'serif|sans-serif|monospace',
  'font-weight|font-style|text-align|text-transform|text-decoration-line|white-space|vertical-align|border-collapse|display': '[a-z0-9 -]{1,40}',
}).map(([name, value]) => [new RegExp(`^(${name})$`), new RegExp(`^(${value})$`)])
const FONTS = { serif: 'Georgia, serif', 'sans-serif': 'var(--al-font-ui)', monospace: 'var(--al-font-mono)' }

/** What an element puts beside its text by itself, as in mail.css. */
const INDENT = { sign: ['padding-left', 26], blockquote: ['padding-left', 15], dd: ['margin-left', 40] }
const CELL = new Set(['td', 'th'])

/** `sides`: px around it on the way in. So much narrower than the page a width in px has to be, that it needs no scrolling there. */
function style(el, s, tag, sides) {
  for (const [name, value] of Object.entries(s ?? {})) {
    if (typeof value !== 'string' || !RULES.some(([n, v]) => n.test(name) && v.test(value)) || (name === 'display' && !/^(block|inline|inline-block)$/.test(value))) continue
    const wide = name === 'width' && value.endsWith('px') && !CELL.has(tag)
    el.style.setProperty(name, wide ? within(value, sides) : name === 'font-family' ? FONTS[value] : value)
  }
}
const within = (width, sides) => `min(${width}, calc(100cqi - ${Math.round(sides)}px))`

const SIDES = ['padding-left', 'padding-right', 'margin-left', 'margin-right', 'border-left', 'border-right']
function beside(tag, s = {}) {
  const [name, width] = INDENT[tag] ?? []
  let own = name && !(name in s) ? width : 0
  for (const k of SIDES) own += parseFloat(s[k]) || 0
  return own
}

const count = (v, max) => (Number.isInteger(v) && v > 0 && v <= max ? v : undefined)

/**
 * @param {any[]} nodes
 * @param {{ link: (el: HTMLElement, href: string) => void, picture: (el: HTMLElement, id: string) => void }} on
 *   `link` gives an element that leads somewhere its keys; `picture` keeps the place of a picture that may come
 * @returns {DocumentFragment}
 */
export function draw(nodes, on, doc = document) {
  const into = (parent, list, depth, sides) => {
    for (const n of list) {
      if (typeof n === 'string') parent.append(n)
      else if (TAGS.has(n?.t) && depth < 500) parent.append(one(n, depth, sides))
    }
    return parent
  }
  const one = (n, depth, sides) => {
    const a = n.a ?? {}
    if (n.t === 'img') return picturePlace(a, on, doc, sides)
    const el = doc.createElement(n.t)
    const sign = n.t === 'li' && /^([1-9]\d{0,2}\.|•)$/.test(a.sign) ? a.sign : ''
    const around = beside(sign ? 'sign' : n.t, n.s)
    // Its own margins are outside of its width.
    style(el, n.s, n.t, sides + (parseFloat(n.s?.['margin-left']) || 0) + (parseFloat(n.s?.['margin-right']) || 0))
    if (['rtl', 'ltr', 'auto'].includes(a.dir)) el.dir = a.dir
    if (n.t === 'table' && a.role === 'presentation') el.setAttribute('role', 'presentation')
    if (n.t === 'td' || n.t === 'th') {
      if (count(a.colspan, 100)) el.colSpan = a.colspan
      if (count(a.rowspan, 100)) el.rowSpan = a.rowspan
    }
    if (sign) el.dataset.sign = sign
    if (sign.length > 3) el.dataset.long = ''
    if (n.t === 'details') {
      el.className = 'quote'
      el.append(Object.assign(doc.createElement('summary'), { textContent: 'Quoted text' }))
    }
    if (n.t === 'a' && typeof a.href === 'string' && /^https?:\/\//.test(a.href)) {
      // Without `href` a browser can neither look it up beforehand, nor follow it by itself, nor drag it out.
      el.setAttribute('role', 'link')
      el.tabIndex = 0
      if (typeof a.goes === 'string') el.dataset.goes = a.goes
      on.link(el, a.href)
    }
    return into(el, Array.isArray(n.c) ? n.c : [], depth + 1, sides + around)
  }
  return into(doc.createDocumentFragment(), nodes, 0, 0)
}

/** Where a picture is, or would be: its own words, in a box of the size it has. */
function picturePlace(a, on, doc, sides) {
  const alt = typeof a.alt === 'string' ? a.alt : ''
  const el = doc.createElement('span')
  el.className = 'pic'
  el.setAttribute('role', 'img')
  el.setAttribute('aria-label', alt || 'Picture')
  // Drawn by the style sheet, so that it is no text of the mail that a note could be on. A small one has no room for them.
  el.dataset.alt = a.small ? '' : alt
  if (count(a.w, 1_200)) {
    el.style.setProperty('--w', `${a.w}px`)
    el.style.setProperty('width', within(`${a.w}px`, sides))
  }
  if (count(a.h, 2_000)) el.style.setProperty('--h', `${a.h}px`)
  if (typeof a.p === 'string') on.picture(el, a.p)
  else el.dataset.none = ''
  return el
}

/** How high a picture may be, when the mail does not say it; and one too narrow to be looked at. */
const MOST = 2_400
const MOST_THIN = 200

/** The picture in its place. */
export function fill(el, url, { width, height }, doc = document) {
  const img = doc.createElement('img')
  img.alt = el.getAttribute('aria-label') === 'Picture' ? '' : el.getAttribute('aria-label')
  img.decoding = 'async'
  img.draggable = false
  // What the mail says of one side goes; the other follows. With neither it is as large as it is.
  const [w, h] = ['--w', '--h'].map((k) => parseFloat(el.style.getPropertyValue(k)))
  let across = w || (h ? (h * width) / height : width)
  const most = Math.min(Math.min(across, width) < 24 ? MOST_THIN : MOST, h ? h * 1.25 : MOST)
  if ((across * height) / width > most) across = Math.max(1, (most * width) / height)
  img.style.width = `${Math.round(across)}px`
  img.style.aspectRatio = `${width} / ${height}`
  img.src = url
  el.replaceWith(img)
}
