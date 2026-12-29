// A mail's own CSS, as the few things about each element that may reach the page. No sheet and no class of the mail's ever does:
// the rules are read here, matched here (cascade below), and what is left is a list of properties this file knows, each with a
// value written anew in its own terms (a colour as #rrggbb, a length in px within bounds). A declaration that is not understood
// is not there. So nothing can load, run, move over the page's own parts, or hide them.
//
// `hides` is told apart from the rest: what a mail hides is taken out of it (sanitize.js), neither shown nor sent.
//
// Not read: rules for a width or a device (`@media (max-width…)`), for a state (`:hover`), by an attribute or a sibling, and
// anything with a backslash, which could be another word to a browser than to us.

import { decode } from './entities.js'
import { Work } from './work.js'

/** Of a mail's sheets together, in characters. What is over it is not read: the mail then looks plainer. */
export const MAX_CSS = 200_000
const MAX_STYLE = 8_000
const MAX_RULES = 5_000
const MAX_SELECTORS = 10_000
/** Of one selector. No sheet of a mail has a longer one that is read here: it has 12 words at most. */
const MAX_SELECTOR = 500

// ---- text to rules -----------------------------------------------------------------------------------------------------

/** Without comments; one inside a string is the string's own text. */
export function stripComments(s) {
  let out = ''
  let from = 0
  let quote = ''
  for (let i = 0; i < s.length; i++) {
    if (quote) {
      if (s[i] === quote) quote = ''
    } else if (s[i] === '"' || s[i] === "'") quote = s[i]
    else if (s[i] === '/' && s[i + 1] === '*') {
      out += `${s.slice(from, i)} `
      const end = s.indexOf('*/', i + 2)
      if (end < 0) return out
      i = end + 1
      from = end + 2
    }
  }
  return out + s.slice(from)
}

/** The first of `stops` from `i` on, outside strings, brackets and blocks; the end when there is none. */
function scan(s, i, stops) {
  let round = 0
  let curly = 0
  let quote = ''
  for (; i < s.length; i++) {
    const c = s[i]
    if (quote) {
      if (c === quote) quote = ''
    } else if (c === '"' || c === "'") quote = c
    else if (c === '(') round++
    else if (c === ')') round = Math.max(0, round - 1)
    else if (round === 0 && curly === 0 && stops.includes(c)) return i
    else if (c === '{') curly++
    else if (c === '}') curly = Math.max(0, curly - 1)
  }
  return s.length
}

/** What styleOf reads. The others are not handed around, so a rule has as many declarations as there are names here, twice. */
const NAMES =
  /^(color|background(-color)?|font(-(size|style|weight|family))?|text-(align|transform|decoration(-line)?)|-webkit-text-align|white-space|vertical-align|line-height|letter-spacing|(padding|margin)(-(top|right|bottom|left))?|(max-)?(width|height)|border(-(top|right|bottom|left))?(-(color|width|style))?|border-(collapse|radius|spacing)|list-style(-type)?|display|visibility|opacity|overflow(-[xy])?)$/

/** `a: b; c: d !important` as [{ name, value, important }], each name once, where it came last. */
function declarations(s) {
  const out = new Map()
  for (let i = 0; i < s.length; ) {
    const end = scan(s, i, ';')
    const m = /^\s*(-?[a-z][a-z-]{0,40})\s*:([^]*)$/i.exec(s.slice(i, end))
    i = end + 1
    // Past 300 characters it is a data: picture or a trick.
    if (!m || m[2].length > 300 || /[\\<{}@]/.test(m[2])) continue
    const name = m[1].toLowerCase()
    if (!NAMES.test(name)) continue
    const value = m[2].replace(/!\s*important\s*$/i, '')
    const important = value !== m[2]
    const key = important ? `!${name}` : name
    out.delete(key)
    out.set(key, { name, value: value.replace(/\s+/g, ' ').trim().toLowerCase(), important })
  }
  return [...out.values()]
}

/** A `style` attribute, as it is written in the HTML. */
export const inlineStyle = (raw) => (raw && raw.length <= MAX_STYLE ? declarations(stripComments(decode(raw))) : [])

const COMPOUND = /^(\*|[a-z][a-z0-9]*)?((?:[.#][a-z_-][\w-]*)*)$/i

/** One selector as its parts from the last to the first, or null for one that is not read here. */
function selectorOf(text) {
  if (text.length > MAX_SELECTOR) return null
  const words = text.match(/>|[^\s>]+/g) ?? []
  const parts = []
  let weight = 0
  let child = false
  if (words.length > 12) return null
  for (const word of words) {
    if (word === '>') {
      if (child || !parts.length) return null
      child = true
      continue
    }
    const m = COMPOUND.exec(word)
    if (!m) return null
    const tag = m[1] && m[1] !== '*' ? m[1].toLowerCase() : null
    const names = m[2].match(/[.#][^.#]+/g) ?? []
    weight += (tag ? 1 : 0) + names.reduce((n, x) => n + (x[0] === '#' ? 10_000 : 100), 0)
    parts.unshift({ tag, ids: names.filter((x) => x[0] === '#').map((x) => x.slice(1)), classes: names.filter((x) => x[0] === '.').map((x) => x.slice(1)), child })
    child = false
  }
  return child || !parts.length ? null : { parts, weight }
}

/** The rules of a sheet, in order: [{ selectors, declarations }]. */
export function rulesOf(text) {
  const out = []
  const read = (s, depth) => {
    for (let i = 0; i < s.length && out.length < MAX_RULES; ) {
      const open = scan(s, i, '{;}')
      const head = s.slice(i, open).replace(/<!--|-->/g, '').trim()
      if (s[open] !== '{') {
        // `@import …;` and what is no rule.
        i = open + 1
        continue
      }
      const close = scan(s, open + 1, '}')
      const block = s.slice(open + 1, close)
      i = close + 1
      if (head[0] === '@') {
        if (depth < 3 && /^@media\s+(only\s+)?(screen|all)$/i.test(head)) read(block, depth + 1)
        continue
      }
      if (!head || /[\\<]/.test(head)) continue
      const selectors = head.split(',').slice(0, 100).map(selectorOf).filter(Boolean)
      const list = declarations(block)
      if (selectors.length && list.length) out.push({ selectors, declarations: list })
    }
  }
  read(stripComments(text.slice(0, MAX_CSS)), 0)
  return out
}

// ---- which rules are an element's ----------------------------------------------------------------------------------------

/**
 * Answers, for an element of the parsed tree, its declarations with the one that wins last.
 * @param {string[]} sheets @param {Work} work counts each look at an element and each declaration that is handed out
 */
export function cascade(sheets, work = new Work()) {
  const byTag = new Map()
  const byName = new Map()
  const every = []
  let order = 0
  for (const rule of rulesOf(sheets.join('\n'))) {
    for (const { parts, weight } of rule.selectors) {
      const [last] = parts
      if (order >= MAX_SELECTORS) break
      const entry = { parts, weight, order: order++, declarations: rule.declarations }
      const [map, key] = last.ids[0] ? [byName, `#${last.ids[0]}`] : last.classes[0] ? [byName, `.${last.classes[0]}`] : [byTag, last.tag]
      if (key === null) every.push(entry)
      else if (map.has(key)) map.get(key).push(entry)
      else map.set(key, [entry])
    }
  }
  const namesOf = (el) => (el.names ??= {
    id: decode(el.attrs.get('id') ?? '').trim(),
    classes: new Set(decode(el.attrs.get('class') ?? '').split(/\s+/).filter(Boolean).slice(0, 50)),
  })
  const fits = (el, part) => {
    work.take(1 + part.ids.length + part.classes.length)
    if (part.tag && part.tag !== el.name) return false
    const own = namesOf(el)
    return part.ids.every((id) => id === own.id) && part.classes.every((c) => own.classes.has(c))
  }
  const matches = (el, parts) => {
    if (!fits(el, parts[0])) return false
    // From the last part up: the nearest ancestor that fits is taken, and for a `>` the parent alone. A chain that mixes the two
    // may be missed, which costs a look.
    let at = el
    for (let k = 1; k < parts.length; k++) {
      const child = parts[k - 1].child
      at = at.parent
      while (!child && at?.parent && !fits(at, parts[k])) at = at.parent
      if (!at?.parent || !fits(at, parts[k])) return false
    }
    return true
  }
  return (el) => {
    const own = namesOf(el)
    const found = [every, byTag.get(el.name), byName.get(`#${own.id}`), ...[...own.classes].map((c) => byName.get(`.${c}`))]
      .flatMap((list) => list ?? [])
      .filter((r) => matches(el, r.parts))
      .sort((a, b) => a.weight - b.weight || a.order - b.order)
      .flatMap((r) => (work.take(r.declarations.length), r.declarations))
    const all = [...found, ...inlineStyle(el.attrs.get('style'))]
    return [...all.filter((d) => !d.important), ...all.filter((d) => d.important)]
  }
}

// ---- values --------------------------------------------------------------------------------------------------------------

const COLOUR_NAMES =
  'aliceblue f0f8ff antiquewhite faebd7 aqua 00ffff aquamarine 7fffd4 azure f0ffff beige f5f5dc bisque ffe4c4 black 000000 blanchedalmond ffebcd blue 0000ff blueviolet 8a2be2 brown a52a2a burlywood deb887 cadetblue 5f9ea0 chartreuse 7fff00 chocolate d2691e coral ff7f50 cornflowerblue 6495ed cornsilk fff8dc crimson dc143c cyan 00ffff darkblue 00008b darkcyan 008b8b darkgoldenrod b8860b darkgray a9a9a9 darkgreen 006400 darkgrey a9a9a9 darkkhaki bdb76b darkmagenta 8b008b darkolivegreen 556b2f darkorange ff8c00 darkorchid 9932cc darkred 8b0000 darksalmon e9967a darkseagreen 8fbc8f darkslateblue 483d8b darkslategray 2f4f4f darkslategrey 2f4f4f darkturquoise 00ced1 darkviolet 9400d3 deeppink ff1493 deepskyblue 00bfff dimgray 696969 dimgrey 696969 dodgerblue 1e90ff firebrick b22222 floralwhite fffaf0 forestgreen 228b22 fuchsia ff00ff gainsboro dcdcdc ghostwhite f8f8ff gold ffd700 goldenrod daa520 gray 808080 green 008000 greenyellow adff2f grey 808080 honeydew f0fff0 hotpink ff69b4 indianred cd5c5c indigo 4b0082 ivory fffff0 khaki f0e68c lavender e6e6fa lavenderblush fff0f5 lawngreen 7cfc00 lemonchiffon fffacd lightblue add8e6 lightcoral f08080 lightcyan e0ffff lightgoldenrodyellow fafad2 lightgray d3d3d3 lightgreen 90ee90 lightgrey d3d3d3 lightpink ffb6c1 lightsalmon ffa07a lightseagreen 20b2aa lightskyblue 87cefa lightslategray 778899 lightslategrey 778899 lightsteelblue b0c4de lightyellow ffffe0 lime 00ff00 limegreen 32cd32 linen faf0e6 magenta ff00ff maroon 800000 mediumaquamarine 66cdaa mediumblue 0000cd mediumorchid ba55d3 mediumpurple 9370db mediumseagreen 3cb371 mediumslateblue 7b68ee mediumspringgreen 00fa9a mediumturquoise 48d1cc mediumvioletred c71585 midnightblue 191970 mintcream f5fffa mistyrose ffe4e1 moccasin ffe4b5 navajowhite ffdead navy 000080 oldlace fdf5e6 olive 808000 olivedrab 6b8e23 orange ffa500 orangered ff4500 orchid da70d6 palegoldenrod eee8aa palegreen 98fb98 paleturquoise afeeee palevioletred db7093 papayawhip ffefd5 peachpuff ffdab9 peru cd853f pink ffc0cb plum dda0dd powderblue b0e0e6 purple 800080 rebeccapurple 663399 red ff0000 rosybrown bc8f8f royalblue 4169e1 saddlebrown 8b4513 salmon fa8072 sandybrown f4a460 seagreen 2e8b57 seashell fff5ee sienna a0522d silver c0c0c0 skyblue 87ceeb slateblue 6a5acd slategray 708090 slategrey 708090 snow fffafa springgreen 00ff7f steelblue 4682b4 tan d2b48c teal 008080 thistle d8bfd8 tomato ff6347 turquoise 40e0d0 violet ee82ee wheat f5deb3 white ffffff whitesmoke f5f5f5 yellow ffff00 yellowgreen 9acd32'.split(
    ' ',
  )
const COLOURS = new Map(Array.from({ length: COLOUR_NAMES.length / 2 }, (_, i) => [COLOUR_NAMES[2 * i], COLOUR_NAMES[2 * i + 1]]))

const hex = (rgb) => `#${rgb.map((v) => Math.round(Math.min(255, Math.max(0, v))).toString(16).padStart(2, '0')).join('')}`
export const rgbOf = (colour) => [1, 3, 5].map((i) => parseInt(colour.slice(i, i + 2), 16))

/** `{ colour: '#rrggbb', alpha }`, or null for what is no colour here. */
export function colourOf(value) {
  const v = value.trim().toLowerCase()
  if (v === 'transparent') return { colour: '#000000', alpha: 0 }
  if (COLOURS.has(v)) return { colour: `#${COLOURS.get(v)}`, alpha: 1 }
  let m = /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/.exec(v)
  if (m) {
    const h = m[1].length < 6 ? [...m[1]].map((c) => c + c).join('') : m[1]
    return { colour: `#${h.slice(0, 6)}`, alpha: h.length === 8 ? parseInt(h.slice(6), 16) / 255 : 1 }
  }
  m = /^(rgb|hsl)a?\(([\d.%\s,/a-z-]{1,80})\)$/.exec(v)
  if (!m) return null
  const parts = m[2].split(/[\s,/]+/).filter(Boolean)
  if (parts.length < 3 || parts.length > 4 || !parts.every((p) => /^-?\d{0,6}(\.\d{0,10})?(%|deg)?$/.test(p) && /\d/.test(p))) return null
  const n = parts.map(parseFloat)
  const alpha = parts.length === 4 ? Math.min(1, Math.max(0, parts[3].endsWith('%') ? n[3] / 100 : n[3])) : 1
  if (m[1] === 'rgb') return { colour: hex(n.slice(0, 3).map((x, i) => (parts[i].endsWith('%') ? x * 2.55 : x))), alpha }
  const [h, s, l] = [((n[0] % 360) + 360) % 360, Math.min(1, Math.max(0, n[1] / 100)), Math.min(1, Math.max(0, n[2] / 100))]
  const f = (k0) => {
    const k = (k0 + h / 30) % 12
    return 255 * (l - s * Math.min(l, 1 - l) * Math.max(-1, Math.min(k - 3, 9 - k, 1)))
  }
  return { colour: hex([f(0), f(8), f(4)]), alpha }
}

/** A colour seen over another. */
export function over({ colour, alpha }, under) {
  if (alpha >= 1) return colour
  const [a, b] = [rgbOf(colour), rgbOf(under)]
  return hex(a.map((v, i) => v * alpha + b[i] * (1 - alpha)))
}

const light = (colour) => {
  const [r, g, b] = rgbOf(colour).map((v) => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4))
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}
/** From 1 to 21: https://www.w3.org/TR/WCAG22/#dfn-contrast-ratio */
export function contrast(a, b) {
  const [x, y] = [light(a), light(b)].sort((p, q) => q - p)
  return (x + 0.05) / (y + 0.05)
}

const UNITS = { px: 1, pt: 4 / 3, pc: 16, in: 96, cm: 96 / 2.54, mm: 9.6 / 2.54, rem: 16 }
/** A length in px; `em` is the font's size. NaN for anything else. */
export function lengthOf(value, em = 14) {
  const m = /^([+-]?(?:\d{1,6}(?:\.\d{0,10})?|\.\d{1,10}))(px|pt|pc|in|cm|mm|rem|em|ex|ch)?$/.exec(value)
  if (!m) return NaN
  const n = Number(m[1])
  if (!m[2]) return n === 0 ? 0 : NaN
  return n * (UNITS[m[2]] ?? (m[2] === 'em' ? em : em / 2))
}
const px = (n, max, min = 0) => (Number.isNaN(n) ? null : `${Math.round(Math.min(max, Math.max(min, n)) * 10) / 10}px`)

const SIZES = { 'xx-small': 9, 'x-small': 10, small: 13, medium: 16, large: 18, 'x-large': 24, 'xx-large': 32, 'xxx-large': 48 }
/** What a font's size becomes in px, inside one of `em`; NaN when it is none. */
export function fontSizeOf(value, em) {
  if (SIZES[value]) return SIZES[value]
  if (value === 'smaller') return em / 1.2
  if (value === 'larger') return em * 1.2
  const percent = /^(\d{1,4}(?:\.\d{0,6})?)%$/.exec(value)
  return percent ? (em * Number(percent[1])) / 100 : lengthOf(value, em)
}

const SIDES = ['top', 'right', 'bottom', 'left']
const four = (value) => {
  const v = value.split(' ')
  return v.length > 4 ? null : [v[0], v[1] ?? v[0], v[2] ?? v[0], v[3] ?? v[1] ?? v[0]]
}
const WORDS = {
  'font-style': /^(normal|italic|oblique)$/,
  'text-transform': /^(none|uppercase|lowercase|capitalize)$/,
  'white-space': /^(normal|pre|pre-wrap|pre-line)$/,
  'vertical-align': /^(baseline|top|middle|bottom|sub|super|text-top|text-bottom)$/,
  'border-collapse': /^(collapse|separate)$/,
  'list-style-type': /^(none|disc|circle|square|decimal|lower-alpha|upper-alpha|lower-roman|upper-roman|lower-latin|upper-latin)$/,
}
const LINE = /^(solid|dashed|dotted|double)$/
const MONO = /\b(monospace|courier|consolas|menlo|monaco)\b/
const SERIF = /(?<!sans-)\bserif\b|\b(georgia|times|garamond|cambria|palatino)\b/

/** What a `border` says: { width, style, colour }, with `null` for what it does not name; null for what is no border. */
function lineOf(value, em) {
  const line = { width: null, style: null, colour: null }
  for (const part of value.replace(/\s*,\s*/g, ',').match(/[a-z]+\([^)]*\)|[^\s]+/g) ?? []) {
    const width = { thin: 1, medium: 3, thick: 5 }[part] ?? lengthOf(part, em)
    if (!Number.isNaN(width)) line.width = Math.min(Math.max(width, 0), 10)
    else if (LINE.test(part)) line.style = part
    else if (/^(none|hidden)$/.test(part)) line.style = 'none'
    else if (/^(inset|outset|groove|ridge)$/.test(part)) line.style = 'solid'
    else if (colourOf(part)) line.colour = colourOf(part)
    else return null
  }
  return line
}

/**
 * What the declarations of an element come to: `{ style, size, colour, back, hides }`. `style` is what may reach the page, but for
 * the font's size and the colours, which depend on what is around: `size` in px, `colour` and `back` as `colourOf` has them.
 * @param {{ name: string, value: string }[]} list the winner last @param {number} em the size of the font around it
 */
export function styleOf(list, em) {
  const last = new Map()
  const set = (name, value) => (last.delete(name), last.set(name, value))
  for (const { name, value } of list) {
    if (name === 'font') {
      const m = /^((?:[a-z0-9-]+ )*?)([\d.]+(?:px|pt|em|rem|%)|(?:xx?-)?(?:small|large)|medium)(?:\s*\/\s*([\d.]+(?:px|pt|em|%)?))? (.+)$/.exec(value)
      if (!m) continue
      for (const w of m[1].trim().split(' ')) {
        if (/^(bold|bolder|[1-9]00)$/.test(w)) set('font-weight', w)
        if (/^(italic|oblique)$/.test(w)) set('font-style', w)
      }
      set('font-size', m[2])
      if (m[3]) set('line-height', m[3])
      set('font-family', m[4])
    } else set(name, value)
  }
  const get = (name) => last.get(name) ?? ''
  const lines = {}
  const out = { style: {}, size: em, colour: null, back: null, hides: false }

  const size = fontSizeOf(get('font-size'), em)
  if (!Number.isNaN(size)) out.size = Math.min(Math.max(size, 0), 60)
  em = out.size
  for (const [name, value] of last) {
    if (name === 'color') out.colour = colourOf(value) ?? out.colour
    else if (name === 'background-color') out.back = colourOf(value) ?? out.back
    else if (name === 'background') {
      // Of a picture and its place only the colour is taken.
      const found = (value.replace(/url\([^)]*\)/g, ' ').match(/(rgb|hsl)a?\([^)]*\)|[^\s,()]+/g) ?? []).map(colourOf).find(Boolean)
      out.back = found ?? (/^(none|transparent|0|0 0)$/.test(value) ? { colour: '#000000', alpha: 0 } : out.back)
    } else if (WORDS[name]) {
      if (WORDS[name].test(value)) out.style[name] = value
    } else if (name === 'font-weight') {
      if (/^(normal|bold|bolder|lighter|[1-9]00)$/.test(value)) out.style[name] = value === 'bolder' ? 'bold' : value === 'lighter' ? 'normal' : value
    } else if (name === 'font-family') out.style[name] = MONO.test(value) ? 'monospace' : SERIF.test(value) ? 'serif' : 'sans-serif'
    else if (name === 'text-align' || name === '-webkit-text-align') {
      const m = /^(?:-webkit-)?(left|right|center|justify|start|end)$/.exec(value)
      // Words that are pushed apart: Safari marks a note on them in another place.
      if (m) out.style['text-align'] = m[1] === 'justify' ? 'start' : m[1]
    } else if (name === 'text-decoration' || name === 'text-decoration-line') {
      const m = value.match(/\b(underline|line-through|overline)\b/g)
      if (m || /\bnone\b/.test(value)) out.style['text-decoration-line'] = m ? [...new Set(m)].join(' ') : 'none'
    } else if (name === 'line-height') {
      const n = /^\d{0,3}(\.\d{0,8})?$/.test(value) && value !== '.' ? Number(value) : /%$/.test(value) ? parseFloat(value) / 100 : lengthOf(value, em) / (em || 14)
      // Below 1.2 lines lie over each other, and what is painted behind the one hides the other.
      if (value !== 'normal' && !Number.isNaN(n)) out.style[name] = String(Math.round(Math.min(3, Math.max(1.2, n)) * 100) / 100)
    } else if (name === 'letter-spacing') {
      const v = px(lengthOf(value, em), 8, -0.5)
      if (v) out.style[name] = v
    } else if (/^(padding|margin)(-|$)/.test(name)) {
      const [, what, side] = /^(padding|margin)-?(top|right|bottom|left)?/.exec(name)
      const values = side ? { [side]: value } : Object.fromEntries((four(value) ?? []).map((v, i) => [SIDES[i], v]))
      for (const [s, v] of Object.entries(values)) {
        const n = v === 'auto' && what === 'margin' && (s === 'left' || s === 'right') ? 'auto' : px(lengthOf(v, em), 60)
        if (n) out.style[`${what}-${s}`] = n
      }
    } else if (name === 'width' || name === 'max-width') {
      const m = /^(\d{1,3}(?:\.\d{0,4})?)%$/.exec(value)
      const n = m ? `${Math.min(100, Number(m[1]))}%` : px(lengthOf(value, em), 1_200)
      if (n && n !== '0px' && n !== '0%') out.style.width = name === 'width' || !out.style.width ? n : out.style.width
    } else if (name === 'height') {
      const n = px(lengthOf(value, em), 200)
      if (n) out.style.height = n
    } else if (/^border(-(top|right|bottom|left))?(-(color|width|style))?$/.test(name)) {
      const [, , side, , part] = /^border(-(top|right|bottom|left))?(-(color|width|style))?$/.exec(name)
      const sides = side ? [side] : SIDES
      // `border-width: 1px 0` names four sides; a colour with commas and spaces is one for all.
      const values = side || !part || value.includes('(') ? Array(4).fill(value) : (four(value) ?? [])
      for (const [i, s] of sides.entries()) {
        const line = lineOf(values[i] ?? '', em)
        if (!line) continue
        if (!part) lines[s] = { width: line.width ?? 3, style: line.style, colour: line.colour }
        else {
          const what = part === 'color' ? 'colour' : part
          lines[s] = { width: 3, style: null, colour: null, ...lines[s], ...(line[what] === null ? {} : { [what]: line[what] }) }
        }
      }
    } else if (name === 'border-radius') {
      const v = value.split(' ')[0]
      const n = /^\d{1,2}%$/.test(v) ? v : px(lengthOf(v, em), 40)
      if (n) out.style[name] = n
    } else if (name === 'border-spacing') {
      const n = px(lengthOf(value.split(' ')[0], em), 40)
      if (n) out.style[name] = n
    } else if (name === 'list-style') {
      const word = value.split(' ').find((w) => WORDS['list-style-type'].test(w))
      if (word) out.style['list-style-type'] = word
    } else if (name === 'display') {
      if (/^(block|inline|inline-block)$/.test(value)) out.style[name] = value
    }
  }
  for (const [side, { width, style, colour }] of Object.entries(lines)) {
    if (!style || style === 'none' || width === 0 || colour?.alpha < 0.1) continue
    out.style[`border-${side}`] = `${px(width, 10, 1)} ${style} ${colour?.colour ?? '#808080'}`
  }
  const zero = (name) => Math.abs(lengthOf(get(name), em)) < 1
  const cuts = /hidden|clip/.test(`${get('overflow')} ${get('overflow-x')} ${get('overflow-y')}`)
  out.hides =
    get('display') === 'none' ||
    /^(hidden|collapse)$/.test(get('visibility')) ||
    (get('opacity') !== '' && parseFloat(get('opacity')) < 0.1) ||
    (cuts && ['height', 'max-height', 'width', 'max-width'].some(zero))
  return out
}
