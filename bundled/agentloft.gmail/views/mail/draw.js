// A message's tree (backend/sanitize.js) as elements, made one by one. The tree is clean when it comes. This looks at it once more
// and takes only what is listed here, so that a slip there is not a hole here: no other element, no attribute as it was sent, no
// style with an address, and never a text as HTML.

const TAGS = new Set(
  'p div span br hr ul ol li pre code blockquote table thead tbody tr th td caption a img strong em s u sub sup h3 h4 h5 h6 dl dt dd details'.split(' '),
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
  'font-weight|font-style|text-align|text-transform|text-decoration-line|white-space|vertical-align|border-collapse|list-style-type|display': '[a-z0-9 -]{1,40}',
}).map(([name, value]) => [new RegExp(`^(${name})$`), new RegExp(`^(${value})$`)])
const FONTS = { serif: 'Georgia, serif', 'sans-serif': 'var(--al-font-ui)', monospace: 'var(--al-font-mono)' }

function style(el, s) {
  for (const [name, value] of Object.entries(s ?? {})) {
    if (typeof value !== 'string' || !RULES.some(([n, v]) => n.test(name) && v.test(value)) || (name === 'display' && !/^(block|inline|inline-block)$/.test(value))) continue
    el.style.setProperty(name, name === 'font-family' ? FONTS[value] : value)
  }
}

const count = (v, max) => (Number.isInteger(v) && v > 0 && v <= max ? v : undefined)

/**
 * @param {any[]} nodes
 * @param {{ link: (el: HTMLElement, href: string) => void, picture: (el: HTMLElement, id: string) => void }} on
 *   `link` gives an element that leads somewhere its keys; `picture` keeps the place of a picture that may come
 * @returns {DocumentFragment}
 */
export function draw(nodes, on, doc = document) {
  const into = (parent, list, depth) => {
    for (const n of list) {
      if (typeof n === 'string') parent.append(n)
      else if (TAGS.has(n?.t) && depth < 500) parent.append(one(n, depth))
    }
    return parent
  }
  const one = (n, depth) => {
    const a = n.a ?? {}
    if (n.t === 'img') return picturePlace(a, on, doc)
    const el = doc.createElement(n.t)
    style(el, n.s)
    if (['rtl', 'ltr', 'auto'].includes(a.dir)) el.dir = a.dir
    if (n.t === 'table' && a.role === 'presentation') el.setAttribute('role', 'presentation')
    if (n.t === 'td' || n.t === 'th') {
      if (count(a.colspan, 100)) el.colSpan = a.colspan
      if (count(a.rowspan, 100)) el.rowSpan = a.rowspan
    }
    if (n.t === 'ol' && count(a.start, 99_999)) el.start = a.start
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
    return into(el, Array.isArray(n.c) ? n.c : [], depth + 1)
  }
  return into(doc.createDocumentFragment(), nodes, 0)
}

/** Where a picture is, or would be: its own words, in a box of the size it has. */
function picturePlace(a, on, doc) {
  const alt = typeof a.alt === 'string' ? a.alt : ''
  const el = doc.createElement('span')
  el.className = 'pic'
  el.setAttribute('role', 'img')
  el.setAttribute('aria-label', alt || 'Picture')
  // Drawn by the style sheet, so that it is no text of the mail that a note could be on.
  el.dataset.alt = alt
  if (count(a.w, 1_200)) el.style.setProperty('--w', `${a.w}px`)
  if (count(a.h, 2_000)) el.style.setProperty('--h', `${a.h}px`)
  if (typeof a.p === 'string') on.picture(el, a.p)
  else el.dataset.none = ''
  return el
}

/** The picture in its place. */
export function fill(el, url, { width, height }, doc = document) {
  const img = doc.createElement('img')
  img.alt = el.dataset.alt
  img.decoding = 'async'
  img.draggable = false
  // What the mail says of one side goes; the other follows. With neither it is as large as it is.
  const [w, h] = ['--w', '--h'].map((k) => parseFloat(el.style.getPropertyValue(k)))
  const across = w || (h ? (h * width) / height : width)
  img.style.width = `${Math.round(across)}px`
  img.style.aspectRatio = `${width} / ${height}`
  img.src = url
  el.replaceWith(img)
}
