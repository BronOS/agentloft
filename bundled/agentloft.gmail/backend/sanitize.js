// A mail's HTML as the tree the page is drawn from.
//
// Anyone can send the person a mail, so nothing of it is passed on as it came. The tree holds only elements of TAGS, each with
// `s` (properties and values that css.js wrote anew) and `a` (a few attributes made here): { t, s?, a?, c? }, and texts as strings.
// There is no class, id, title, handler, sheet or address in it but a link's `href`, http or https; a picture is a number. The
// page (views/mail/draw.js) makes its elements from this one by one and checks each once more.
//
// An agent gets the words of this tree (saying.js), so what is in it has to be there for the person to see. How large a text is, on
// what ground it stands and how far off is decided here, in `one`, for the page's sheet adds nothing that grows with nesting:
//
// - What the mail hides (`display: none`, no size, letters of 3 px and less) is taken out: neither shown nor sent.
// - Size: written wherever it changes, 9 px at least. `<sub>` in `<sub>` is no smaller.
// - Colour: against the ground that is really painted there. An element that has one is always made; one inside a line paints what
//   is in it, or becomes a box; no box is narrower than what is in it (mail.css); cells lie side by side, never over each other.
// - Place: what a mail puts beside its text is bounded for all of it together, along a row as well as inwards. The next words are at
//   most MAX_DOWN of nothing below the last ones, or twice that where a row ends: still less than a screen. Pictures are not in
//   that sum and do not end it. What only a browser knows is the page's to say (views/mail/fit.js): that a mail is wide, that it
//   goes on below pictures, and which cells do not hold their words.
// - The signs of a list are numbers or dots made here, the same for the page and for an agent.
// - Characters that draw nothing or turn the text around are taken out of every text.
// - Older mail quoted in this one is folded, and `details` marks it; a forwarded mail is what this one is for, and is not.
// - A link whose words name another address says where it goes (`goes`). A picture of up to 3 px is a tracker, and dropped.
//
// Each element is looked at once: what is inside one is counted while its children are made, never by walking them again.

import { cascade, contrast, over, rgbOf, styleOf } from './css.js'
import { decode } from './entities.js'
import { attrText, elsewhere, safeHref } from './hosts.js'
import { parse } from './html.js'
import { textOf } from './saying.js'
import { Work } from './work.js'

/** Elements the page may be asked for. */
export const TAGS = new Set(
  'p div span br hr ul ol li pre code blockquote table tbody tr th td a img strong em s u sub sup h3 h4 h5 h6 dl dt dd details'.split(' '),
)
const RENAME = {
  b: 'strong', i: 'em', strike: 's', del: 's', ins: 'u', tt: 'code', kbd: 'code', samp: 'code', var: 'em', cite: 'em', dfn: 'em',
  mark: 'strong', center: 'div', section: 'div', article: 'div', header: 'div', footer: 'div', main: 'div', nav: 'div', aside: 'div',
  address: 'div', thead: 'tbody', tfoot: 'tbody', listing: 'pre', body: 'div', details: 'div', summary: 'div', figure: 'div', figcaption: 'div',
  fieldset: 'div', legend: 'div', hgroup: 'div', form: 'div', dir: 'ul', menu: 'ul', font: 'span', small: 'span', big: 'span', label: 'span',
}
/** What each part of a table may be in; anywhere else it is a block. A `thead` is a `tbody`: a browser would draw it above what is written before it. */
const SEATS = { table: null, tbody: ['table'], tr: ['table', 'tbody'], td: ['table', 'tbody', 'tr'], th: ['table', 'tbody', 'tr'] }
const isPart = (name) => Object.hasOwn(SEATS, name)
const isCell = (name) => name === 'td' || name === 'th'
const INLINE = new Set(['span', 'a', 'strong', 'em', 's', 'u', 'sub', 'sup', 'code'])
/** A mail's own headings are below the page's, which has two levels. Their sizes stay. */
const HEADINGS = { h1: 28, h2: 21, h3: 16.5, h4: 14, h5: 12, h6: 11 }
const MONO = new Set(['code', 'tt', 'kbd', 'samp', 'pre', 'listing'])

/** Of one mail: more is cut, and said. */
const MAX_OUT = 20_000
const MAX_PICTURES = 200
/** One picture may stand in many places. */
const MAX_PLACES = 400
const MAX_DATA_PICTURE = 7_000_000
/** Of a picture's own words, and of those of all in a mail. */
const MAX_WORDS = 100
const MAX_ALL_WORDS = 1_000
/** Letters up to this size are not there to be read. */
const HIDDEN_SIZE = 3
const SMALLEST = 9
export const TEXT_SIZE = 14
const LINE_HEIGHT = 1.55

/** In px. How far boxes in boxes may push a text to the side, and with them what stands before it in its rows. */
const MAX_NEST = 240
const MAX_FAR = 900
/** Nothing to see, one under the other: less than a small window is high. And beside each other, in a line. */
const MAX_DOWN = 400
const MAX_ALONG = 500
const MAX_LINES = 6
const MAX_COLUMNS = 1_000
/** Boxes with a width of their own in each other. Safari looks twice at what is in one, so 30 of them are a billion looks. */
const MAX_WIDTHS = 6
/** What views/mail/mail.css puts around these by itself: inwards; above; below. */
const INDENT = { blockquote: ['padding', 15], dd: ['margin', 40] }
/** Room for the sign of a list's point, inside the point: on its own ground, and as much there to see as its words. */
const SIGN = 26
const MAX_SIGN = 999
const ABOVE = { h3: 14, h4: 14, h5: 14, h6: 14 }
const BELOW = { p: 12, ul: 12, ol: 12, dl: 12, pre: 12, blockquote: 12, h3: 8, h4: 8, h5: 8, h6: 8 }
const HR = 25

const INK = '#202124'
const PAPER = '#ffffff'
/** What views/mail/mail.css gives a link on the white sheet. */
const LINK_INK = '#0b57d0'

/**
 * What surely draws something: letters, numbers, punctuation and signs, but not those of them that are blank by what they are. All
 * else counts as nothing there, so that a character nobody thought of hides no words.
 */
const DRAWS = /(?![\p{DI}\u2800\ufffc\u{1d159}])[\p{L}\p{N}\p{P}\p{S}]/u

/** Without what draws nothing or turns the text around; a joiner stays between two letters or emoji. */
export function visible(text) {
  return text
    .toWellFormed()
    .replace(/[\u2028\u2029]/g, '\n')
    .replace(/(?![\t\n])\p{Cc}/gu, '')
    .replace(/(?<![^\s\p{Cf}])[\u200c\u200d]|[\u200c\u200d](?![^\s\p{Cf}])/gu, '')
    .replace(/(?![\u200c\u200d])(?![\ufe0e\ufe0f])[\p{Cf}\p{Co}\p{DI}\u2800\ufffc\u{1d159}]/gu, '')
    // Which of two looks a sign has: only right after one.
    .replace(/(?<![\p{N}\p{P}\p{S}])[\ufe0e\ufe0f]/gu, '')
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

const attr = (n, name) => decode(n.attrs.get(name) ?? '').trim()
const classes = (n) => attr(n, 'class').toLowerCase().split(/\s+/)
const px = (v) => parseFloat(v) || 0

// ---- what stands between two things to see -------------------------------------------------------------------------------

/** How much of nothing there is since the last ink. What is over the limits is left out. A picture is no ink: it may be blank, or not there. */
export class Blank {
  down = 0
  along = 0
  lines = 0

  /** Words. */
  ends() {
    this.down = this.along = this.lines = 0
  }

  /** Whether there is room for so many px more of nothing. */
  room(height) {
    if (!(height > 0)) return true
    if (this.down + height > MAX_DOWN) return false
    this.down += height
    return true
  }

  line(height) {
    if (this.lines >= MAX_LINES || !this.room(height)) return false
    this.lines++
    this.along = 0
    return true
  }

  /** A text with its blanks within bounds, and without words that draw nothing. `keep`: line ends and spaces are drawn as they are written. */
  text(text, o) {
    return text.replace(/\s+|\S+/g, (run) => {
      if (/^\s/.test(run)) return this.#blanks(run, o)
      if (!DRAWS.test(run)) return ''
      this.ends()
      return run
    })
  }

  #blanks(run, { keep, size, line }) {
    if (!keep) run = run.replace(/[ \t\n]+/g, ' ')
    // What is before a line end takes no place.
    const lines = run.split('\n')
    const kept = lines.slice(1).filter(() => this.line(line)).map(() => '\n')
    for (const c of lines.at(-1)) {
      // In a box as narrow as a letter each of these has a line of its own. A plain space or a tab hangs at the end of one.
      if (c !== ' ' && c !== '\t' && !this.room(line)) continue
      if (keep || c !== ' ') this.along += size * (c === '\t' ? 5 : /[\u2001\u2003\u3000]/.test(c) ? 1 : 0.6)
      if (this.along <= MAX_ALONG || (c === ' ' && !keep)) kept.push(c)
    }
    return kept.join('')
  }
}

// ---- older mail in this one -------------------------------------------------------------------------------------------------

/** Quoted mail, as Gmail, Yahoo, Proton, Thunderbird and Apple Mail mark it. */
const isQuote = (n) =>
  classes(n).some((c) => ['gmail_quote', 'gmail_quote_container', 'yahoo_quoted', 'protonmail_quote'].includes(c)) ||
  (n.name === 'blockquote' && attr(n, 'type').toLowerCase() === 'cite')
/** Outlook's: this element and all after it beside it. */
const startsQuote = (n) => Boolean(n?.attrs) && ['divrplyfwdmsg', 'appendonsend', 'mail-editor-reference-message-container', 'ms-outlook-mobile-reference-message'].includes(attr(n, 'id').toLowerCase().replace(/^(x_)+/, ''))

/**
 * The line that programs write over a mail that is passed on. By themselves their marks do not tell it from an answer: Gmail and
 * Apple Mail put both into the same elements, and Outlook has only the subject. The lines are those of Gmail, Apple Mail,
 * Thunderbird and Yahoo: https://github.com/crisp-oss/email-forward-parser/blob/master/lib/parser.ts
 */
const FORWARD = new RegExp(
  `^[\\s>*_-]*(${[
    '(original |start of )?forwarded (message|mail|email)', 'begin forwarded message',
    '(anfang der )?weitergeleiteten? (nachricht|e-?mail)',
    '(début du )?message (transféré|transmis|réexpédié)',
    '(inicio del )?mensaje reenviado',
    '(início da )?mensagem (reencaminhada|encaminhada)',
    '(inizio )?messaggio inoltrato',
    '(begin )?doorgestuurd bericht',
    '(начало )?(переадресованного сообщения|пересылаемое сообщение|пересланное сообщение|перенаправленное сообщение)',
    'початок листа, що пересилається', 'переслане повідомлення',
    '(początek )?(przekazywanej wiadomości|przekazana wiadomość|treść przekazanej wiadomości)',
    'vidarebefordrat (meddelande|mejl|brev)', '(start på )?videresendt (melding|besked|meddelelse)', 'välitetty viesti',
    '(začátek )?(přeposílané zprávy|přeposlaná zpráva)', '(začiatok )?preposlan(ej správy|á správa)',
    'továbbított (levél|üzenet)', 'započni proslijeđenu poruku', 'începe mesajul redirecționat',
    '[iİ]leti başlangıcı', '[iİ]letilen (ileti|mesaj)', '転送された?メッセージ', '转发的邮件', '已转发邮件', '轉寄郵件', '전달된 메일',
  ].join('|')})`,
  'iu',
)
/** What they write before the subject. */
const FORWARD_SUBJECT = /^\s*(fwd?|wg|tr|rv|i|enc|doorst|vs|vb|vl|pd|redir|[iİ]lt|пересл|转发|轉寄|転送|전달)\.?\s*[:：]/iu
export const isForwarded = (subject) => FORWARD_SUBJECT.test(subject)

/** Whether the first words in an element are such a line. */
function isForward(n) {
  let words = ''
  let left = 60
  const walk = (k) => {
    if (left-- <= 0 || words.length > 120) return
    if (k.text !== undefined) words += k.text.slice(0, 400).trimStart()
    else k.children.forEach(walk)
  }
  walk(n)
  return FORWARD.test(words)
}

// ---- looks --------------------------------------------------------------------------------------------------------------------

const LOGO = /(?:^|[^a-z])(?:logo|avatar|icon|badge|spacer|divider|arrow)(?:[^a-z]|$)/i
const FONTS = { 1: '10px', 2: '13px', 3: '16px', 4: '18px', 5: '24px', 6: '32px', 7: '48px' }
const whole = (v, max) => (/^\d{1,5}$/.test(v) && Number(v) >= 1 ? Math.min(Number(v), max) : undefined)
const length = (v) => (/^\d{1,5}(\.\d+)?$/.test(v) ? `${v}px` : v)
const RTL = /[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufefc]/g

/** What an element is by itself and what its older attributes say, as the CSS they stand for. A sheet and a style win over them. */
function presentation(n, x) {
  const out = []
  const say = (name, value) => value && out.push({ name, value: value.toLowerCase() })
  if (HEADINGS[n.name]) say('font-size', `${HEADINGS[n.name]}px`)
  // As the browser has them, but once: inside another one they are no smaller.
  if (MONO.has(n.name) && !x.mono) say('font-size', '0.93em')
  if ((n.name === 'sub' || n.name === 'sup') && !x.low) say('font-size', 'smaller')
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
  const cell = isCell(n.name)
  if (cell || n.name === 'tr') say('vertical-align', attr(n, 'valign'))
  if (cell && x.pad) say('padding', x.pad)
  if (cell && x.lined) say('border', '1px solid #808080')
  if (cell || n.name === 'table') {
    say('width', length(attr(n, 'width')))
    say('height', length(attr(n, 'height')))
  }
  return out
}

/** Of a `list-style-type`: '1.' for all that count, '' for none; undefined when nothing is said. */
const signOf = (type) => (type === undefined ? undefined : type === 'none' ? '' : /^(disc|circle|square)$/.test(type) ? '•' : '1.')

/** Of 255, in the part where two colours differ most: two dark ones may have a contrast that thin letters do not show. */
const apart = (a, b) => Math.max(...rgbOf(a).map((v, i) => Math.abs(v - rgbOf(b)[i])))

const isGrey = (colour) => {
  const v = rgbOf(colour)
  return Math.max(...v) - Math.min(...v) <= 40
}

/** A corner so round that a text in it would stand outside of its ground is less round. */
function lessRound(s) {
  // A line around it would go through the words, too.
  if (!s['border-radius'] || !(s['background-color'] || Object.keys(s).some((k) => /^border-(top|right|bottom|left)$/.test(k)))) return
  const wanted = s['border-radius'].endsWith('%') ? 1_000 : px(s['border-radius'])
  const [across, down] = [Math.min(px(s['padding-left']), px(s['padding-right'])) + 3, Math.min(px(s['padding-top']), px(s['padding-bottom'])) + 3]
  let r = wanted
  while (r > across && r > down && (r - across) ** 2 + (r - down) ** 2 > r ** 2) r--
  if (r !== wanted) s['border-radius'] = `${Math.round(r * 10) / 10}px`
}

/**
 * @param {string} html the text/html part
 * @param {{ cid?: (key: string) => string | null, mark?: string, work?: Work, forwarded?: boolean, first?: boolean,
 *   blank?: Blank }} [o] `cid`: the
 *   picture of the mail's own for a Content-ID, by a name of ours; `mark`: what the pictures' numbers begin with; `forwarded`: the
 *   subject says so; `first`: nothing of the mail stands before it; `blank`: what stands before it
 * @returns {{ tree: any[], paper: boolean, cut: boolean, pictures: { id: string, web?: string, own?: string, data?: string }[] }}
 *   `paper`: the mail has colours of its own, which need the white sheet they were made for; `pictures` by the number in the tree
 * @throws {import('./work.js').TooMuchWork}
 */
export function sanitize(html, { cid = () => null, mark = 'p', work = new Work(), forwarded = false, first = true, blank = new Blank() } = {}) {
  const { root, truncated, styles } = parse(html, work)
  const declared = cascade(styles, work)
  const pictures = new Map()
  let left = MAX_OUT
  let cut = truncated
  let paper = false
  let designed = false
  /** How many words of pictures there may be yet, and pictures that are only words. */
  let words = MAX_ALL_WORDS
  let wordy = MAX_PICTURES
  let places = MAX_PLACES
  /** Up to now, so that an element knows what is in it: all there may be to see, of that texts, and texts and pictures; blanks that
   * are drawn, the lines of them that are counted; boxes, and blocks among them; tables; letters, and those written from the right. */
  const so = { seen: 0, ink: 0, told: first ? 0 : 1, blanks: 0, lines: 0, boxes: 0, blocks: 0, tables: 0, letters: 0, right: 0 }
  /** `so.told` where a forwarded mail begins. */
  let forward = -1

  const tree = children(root, {
    em: TEXT_SIZE, size: TEXT_SIZE, height: LINE_HEIGHT, ink: INK, colour: INK, back: PAPER, band: false, nest: 0, far: 0,
    at: '', row: null, folded: false, link: false, keep: false, mono: false, low: false, turned: false, widths: 0, list: { n: 1, sign: '•' },
  })
  if (paper || (designed && pictures.size)) paper = true
  else plain(tree)
  return { tree, paper, cut, pictures: [...pictures.values()] }

  function children(n, x) {
    const out = []
    const kids = n.children
    const place = placed(x)
    for (const [i, k] of kids.entries()) {
      if (!x.folded && !x.link && (startsQuote(k) || (k.name === 'hr' && startsQuote(kids[i + 1]?.text?.trim() === '' ? kids[i + 2] : kids[i + 1]))) && folds(k)) {
        // The line that Outlook draws above goes with it.
        return [...out, ...fold(kids.slice(i), x, place)]
      }
      out.push(...place.one(k, x))
    }
    place.end()
    return out
  }

  /**
   * Makes the children of one element. In a table those that get cells stand beside each other: each begins where the row does, and
   * the row ends with the most of nothing that one of them has at its end. Else a word in the next cell would end what is counted,
   * for each table in a table again. A cell several rows high counts for every row after it.
   */
  function placed(x) {
    if (!x.at) return { one, end() {} }
    let row = null
    const end = () => {
      if (row) blank.down = Math.max(x.hold.down, row.empty + (row.ink ? 0 : row.from), row.down)
      row = null
    }
    return {
      end,
      one(k, y) {
        const under = x.at !== 'tr' && ['tr', 'thead', 'tbody', 'tfoot', 'caption'].includes(k.name)
        if (under) end()
        if (under || (k.text !== undefined && !k.text.trim())) return one(k, y)
        row ??= { from: blank.down, lines: blank.lines, down: 0, empty: 0, ink: false, before: 0, loose: false }
        // What has no cell gets one with all that is loose beside it, one below the other.
        if (isCell(k.name) || !row.loose) {
          Object.assign(blank, { down: row.from, lines: row.lines, along: 0 })
          row.before = so.ink
        }
        row.loose = !isCell(k.name)
        const made = one(k, y)
        const ink = so.ink > row.before
        if (ink) {
          row.ink = true
          row.down = Math.max(row.down, blank.down)
        } else row.empty = Math.max(row.empty, blank.down - row.from)
        if (k.attrs?.has('rowspan')) x.hold.down = Math.max(x.hold.down, ink ? blank.down : blank.down - row.from)
        return made
      },
    }
  }

  /** Whether an older mail that starts here is folded away: not when it is all there is, and not when it is what is passed on. */
  function folds(n) {
    if (so.told === forward) return false
    if (so.told > 0 && !forwarded && !isForward(n)) return true
    if (so.told > 0) forwarded = false
    forward = so.told
    return false
  }

  function fold(kids, x, place = { one, end() {} }) {
    const { seen } = so
    const c = kids.flatMap((k) => place.one(k, { ...x, folded: true }))
    place.end()
    so.boxes++
    so.blocks++
    return so.seen > seen ? [{ t: 'details', c }] : []
  }

  function one(n, x) {
    if (n.text !== undefined) return textNode(n.text, x)
    if (n.name === 'wbr') return []
    if (left <= 0) {
      cut = true
      return []
    }
    if (!x.folded && !x.link && isQuote(n) && folds(n)) return fold([n], x)
    const { style, size, colour, back, hides } = styleOf([...presentation(n, x), ...declared(n)], x.em)
    if (hides || n.attrs.has('hidden')) return []
    if (n.name === 'br') return drawnLine(x) ? (left--, [{ t: 'br' }]) : []
    if (n.name === 'img') return picture(n, x)
    if (n.name === 'hr') return blank.room(HR) ? (left--, so.seen++, so.blocks++, [{ t: 'hr' }]) : []

    const href = n.name === 'a' && !x.link ? safeHref(attr(n, 'href')) : null
    const web = href && !href.startsWith('mailto:') ? href : null
    let name = HEADINGS[n.name] ? `h${Math.min(6, Number(n.name[1]) + 2)}` : (RENAME[n.name] ?? n.name)
    // A form around rows. What it looks like is nothing's.
    if (x.at && (n.name === 'form' || !(TAGS.has(name) || name === 'caption'))) return children(n, x)
    // What a table is called is its first row: WebKit gives a caption no height when it has a table of its own in it.
    const caption = name === 'caption' && x.at === 'table'
    if (name === 'caption') name = caption ? 'td' : 'div'
    // One in another would stand lower still, and at last beside its ground.
    const moved = (name === 'sub' || name === 'sup') && !x.low
    if (!TAGS.has(name) || (name === 'a' && !web) || ((name === 'sub' || name === 'sup') && x.low)) name = 'span'
    else if (isPart(name) && SEATS[name] && !SEATS[name].includes(x.at)) name = 'div'

    const s = { ...style }
    if (isPart(name)) delete s.display
    // The sign of a list's point is made here, a number or a dot, for the page and for an agent alike. No other kind of number: those
    // are letters, and with a list for each word they would say what its sender likes. One that shows no sign has none for either.
    let sign = signOf(s['list-style-type'])
    delete s['list-style-type']
    if (name === 'li') {
      sign ??= x.list.sign
      const nth = x.list.n++
      if (sign === '1.') sign = nth <= MAX_SIGN ? `${nth}.` : ''
      if (s.display) {
        name = s.display === 'block' ? 'div' : 'span'
        sign = ''
      }
    }
    const inline = s.display === 'inline' || (INLINE.has(name) && !s.display)
    const inner = { ...x, em: size, at: isPart(name) && !isCell(name) ? name : '', link: x.link || Boolean(web) }
    inner.mono ||= MONO.has(n.name)
    if (name === 'ul' || name === 'ol') {
      inner.list = { n: (name === 'ol' && whole(attr(n, 'start'), MAX_SIGN + 1)) || 1, sign: sign ?? (name === 'ol' ? '1.' : '•') }
      // The room for the signs is in the points.
      if (inner.list.sign) delete s['padding-left']
    }
    inner.low ||= moved
    if (s['white-space'] === 'pre') s['white-space'] = 'pre-wrap'
    inner.keep = s['white-space'] ? s['white-space'] !== 'normal' : name === 'pre' || x.keep
    if (s['line-height']) inner.height = Number(s['line-height'])

    const under = x.back
    inner.back = back && back.alpha >= 0.05 ? over(back, under) : under
    inner.band = inline && (x.band || inner.back !== under)
    // In a line only what stands on the line itself is painted: what is of another size or height there paints its own.
    if (inner.back !== under || (inner.band && (moved || Object.keys(s).length || size !== x.em))) s['background-color'] = inner.back
    // The ink. Too close to what is behind it, a text would be there for an agent and not for the person.
    if (web) inner.colour = inner.ink = LINK_INK
    if (colour && colour.alpha >= 0.1) inner.colour = over(colour, inner.back)
    const enough = inner.colour === LINK_INK ? 3 : 2
    const ink = contrast(inner.colour, inner.back) >= enough && apart(inner.colour, inner.back) >= 80 ? inner.colour : contrast(INK, inner.back) >= 4 ? INK : PAPER
    if (ink !== inner.ink) s.color = inner.ink = ink
    if (Math.max(size, SMALLEST) !== x.size && size > HIDDEN_SIZE) {
      inner.size = Math.max(size, SMALLEST)
      s['font-size'] = `${Math.round(inner.size * 10) / 10}px`
    }
    if (!isGrey(inner.back) || Math.min(...rgbOf(inner.back)) < 0xf4 || (!inner.link && !isGrey(ink))) paper = true

    const a = {}
    if (isCell(name)) for (const k of ['colspan', 'rowspan']) if (whole(attr(n, k), 100) > 1) a[k] = whole(attr(n, k), 100)
    if (name === 'table') {
      const pad = attr(n, 'cellpadding')
      Object.assign(inner, { hold: { down: 0 }, spacing: Math.min(px(s['border-spacing']), MAX_NEST), pad: /^\d{1,3}$/.test(pad) ? `${pad}px` : undefined, lined: Number(attr(n, 'border')) > 0 })
    }
    const dir = attr(n, 'dir').toLowerCase()
    inner.turned ||= dir === 'rtl' || dir === 'auto'

    if (inline) for (const k of ['width', 'height', 'min-height', 'margin-top', 'margin-bottom']) delete s[k]
    if (s.width && !isPart(name) && ++inner.widths > MAX_WIDTHS) delete s.width
    if (s.height && !isPart(name)) {
      s['min-height'] = s.height
      delete s.height
    }
    if (name === 'li' && sign) {
      delete s['padding-left']
      delete s['padding-right']
    }
    if (!inwards(s, name, x, inner, sign)) sign = ''
    above(s, name)
    lessRound(s)
    if (name === 'tr') inner.row = { far: inner.far }

    if (!INLINE.has(name)) left--
    const was = { ...so }
    let c = children(n, inner)
    const seen = so.seen > was.seen
    if (href && !web && seen) {
      const to = elsewhere(href, textOf(c, true))
      if (to) c.push(` (${to})`)
    }
    // Blanks in a line stay, whatever was around them.
    if (inline && !seen) return c
    if (!seen && so.blanks > was.blanks && so.lines === was.lines && !isCell(name) && !drawnLine(inner)) return []
    if (!seen && so.blanks === was.blanks) {
      // An empty element is a spacer. One with a colour or a line may be seen, and a cell holds the others in their places.
      c = []
      if (isCell(name)) for (const k of Object.keys(s)) if (/^padding-(left|right)$/.test(k)) delete s[k]
      if (caption) return []
      if (!isPart(name) && !(s['background-color'] && s['min-height']) && !Object.keys(s).some((k) => k.startsWith('border-') && /^border-(top|right|bottom|left)$/.test(k))) return []
      if (name === 'tr' && !blank.room(4 + x.spacing)) return []
    }
    if (name === 'table' && !seen && !s['background-color']) return []
    if (name === 'li' && sign && seen) a.sign = sign
    below(s, name, so.ink > was.ink)
    if (isCell(name) && x.row) {
      x.row.far = inner.far
      if (!seen && s.width?.endsWith('px') && (x.row.far += px(s.width)) > MAX_FAR) delete s.width
    }

    // A block in a line is where browsers differ most: what holds one is a block too.
    const [boxes, blocks] = [so.boxes > was.boxes, so.blocks > was.blocks]
    if (inline && (blocks || (boxes && (s['background-color'] || isTall(s))))) s.display = 'block'
    else if (inline && isTall(s)) s.display = 'inline-block'
    if (!inline || s.display !== style.display) so.boxes++
    if (!/^inline/.test(s.display ?? (inline ? 'inline' : ''))) so.blocks++

    if (web) {
      const to = elsewhere(web, textOf(c, true))
      Object.assign(a, { href: web, ...(to ? { goes: to } : {}) })
    }
    if (dir) {
      // Only where it is written from the right: other words would only stand in another order than they are sent in.
      const right = so.right - was.right
      if (dir === 'ltr' ? x.turned : right > 0 && right * 2 >= so.letters - was.letters) a.dir = dir === 'ltr' ? 'ltr' : 'rtl'
    }
    if (inner.at) c = seated(name, c)
    if (name === 'table') {
      const columns = sideBySide(c)
      // For its looks alone: it has one column, or a table in it, or says so.
      if (so.tables > was.tables || columns < 2 || /^(presentation|none)$/i.test(attr(n, 'role'))) a.role = 'presentation'
      if (px(s['border-spacing']) * (columns + 1) > MAX_NEST) s['border-spacing'] = `${Math.floor(MAX_NEST / (columns + 1))}px`
      if (a.role && (s.width || attr(n, 'width'))) designed = true
      so.tables++
    }
    // A span that says nothing about its text.
    if (name === 'span' && !Object.keys(a).length && Object.keys(s).every((k) => k === 'display' && blocks && !style.display)) return c
    if (INLINE.has(name)) left--
    if (caption) return [{ t: 'tr', c: [{ t: name, ...(Object.keys(s).length ? { s } : {}), a: { colspan: MAX_COLUMNS }, c }] }]
    return [{ t: name, ...(Object.keys(s).length ? { s } : {}), ...(Object.keys(a).length ? { a } : {}), c }]
  }

  /** Room for an empty line. */
  function drawnLine(x) {
    if (!blank.line(x.size * x.height)) return false
    so.lines++
    so.blanks++
    return true
  }

  function textNode(raw, x) {
    if (x.em <= HIDDEN_SIZE) return []
    const text = blank.text(visible(raw), { keep: x.keep, size: x.size, line: x.size * x.height })
    if (!text) return []
    const says = /\S/.test(text)
    if (left-- <= 0) {
      cut ||= says
      return []
    }
    if (says) {
      so.seen++
      so.ink++
      so.told++
      if (x.turned) {
        so.letters += text.match(/\p{L}/gu)?.length ?? 0
        so.right += text.match(RTL)?.length ?? 0
      }
    } else if (/[^ ]/.test(text)) {
      so.blanks++
      if (text.includes('\n')) so.lines++
    }
    return [text]
  }

  /** What stands beside a text, for all the boxes it is in and the cells before it. Answers whether there is room for a list's sign. */
  function inwards(s, name, x, inner, sign) {
    if (isCell(name) && x.row) inner.far = x.row.far
    const fits = (width) => {
      if (inner.nest + width > MAX_NEST || inner.far + width > MAX_FAR) return false
      inner.nest += width
      inner.far += width
      return true
    }
    const signed = name !== 'li' || !sign || fits(SIGN)
    const [what, own] = INDENT[name] ?? []
    if (what && !(`${what}-left` in s) && !(`${what}-right` in s) && !fits(own)) s[`${what}-left`] = s[`${what}-right`] = '0px'
    for (const side of ['left', 'right']) {
      for (const k of [`padding-${side}`, `margin-${side}`, `border-${side}`]) {
        if (!px(s[k]) || fits(px(s[k]))) continue
        if (k.startsWith('border')) delete s[k]
        else s[k] = '0px'
      }
    }
    if (px(s['border-spacing']) && !fits(2 * px(s['border-spacing']))) delete s['border-spacing']
    return signed
  }

  function above(s, name) {
    if (name === 'table' && !blank.room(px(s['border-spacing']))) s['border-spacing'] = '0px'
    if (!s['margin-top'] && ABOVE[name] && !blank.room(ABOVE[name])) s['margin-top'] = '0px'
    vertical(s, ['margin-top', 'border-top', 'padding-top', 'height', 'min-height'])
  }

  function below(s, name, ink) {
    if (!s['margin-bottom'] && BELOW[name] && !blank.room(BELOW[name])) s['margin-bottom'] = '0px'
    if (name === 'table' && !blank.room(px(s['border-spacing']))) s['border-spacing'] = '0px'
    // A height is a bound for what is empty above what is in it, and once more below.
    vertical(s, [...(ink ? ['height', 'min-height'] : []), 'padding-bottom', 'border-bottom', 'margin-bottom'])
  }

  function vertical(s, names) {
    for (const k of names) {
      if (blank.room(px(s[k]))) continue
      if (/^(padding|margin)/.test(k)) s[k] = '0px'
      else delete s[k]
    }
  }

  function picture(n, x) {
    let alt = visible(attrText(n.attrs.get('alt') || n.attrs.get('title') || '')).replace(/\s+/g, ' ').trim()
    const { style } = styleOf([{ name: 'width', value: length(attr(n, 'width')) }, ...declared(n)], x.em)
    const side = (v) => (/px$/.test(v ?? '') ? Math.round(px(v)) : undefined)
    const own = { w: whole(attr(n, 'width'), 1_200) ?? side(style.width), h: whole(attr(n, 'height'), 2_000) ?? side(style.height) }
    if (attr(n, 'width') === '0' || attr(n, 'height') === '0' || own.w <= 3 || own.h <= 3) return []
    const src = attr(n, 'src')
    const web = safeHref(src)
    // An arrow between two words, drawn as a picture.
    if (alt && alt.length <= 3 && !/[\p{L}\p{N}]/u.test(alt) && (own.w <= 48 || LOGO.test(src))) return textNode(` ${alt} `, x)
    let found = null
    if (/^cid:/i.test(src)) found = { own: cid(cidKey(src.slice(4))) }
    else if (/^data:image\/(png|jpeg|jpg|gif|webp);base64,/i.test(src) && src.length <= MAX_DATA_PICTURE) found = { data: src.slice(src.indexOf(',') + 1) }
    else if (web && !web.startsWith('mailto:')) found = { web }
    const what = Object.values(found ?? {})[0]
    // Its words stand in brackets for an agent, and end where they end.
    alt = alt.replace(/[[\]]/g, '').slice(0, Math.min(MAX_WORDS, words)).toWellFormed()
    const small = own.w < SMALL || own.h < SMALL
    if (!what && (!alt || small || wordy-- <= 0)) return []
    if (places-- <= 0) return []
    if (small) {
      if (!blank.room(Math.min(own.h ?? 200, 200))) return []
    } else words -= alt.length
    so.seen++
    so.told++
    left--
    const a = { alt, ...(own.w ? { w: own.w } : {}), ...(own.h ? { h: own.h } : {}), ...(small ? { small: true } : {}) }
    if (what && (pictures.has(what) || pictures.size < MAX_PICTURES)) {
      if (!pictures.has(what)) pictures.set(what, { id: `${mark}${pictures.size + 1}`, ...found })
      a.p = pictures.get(what).id
    }
    return [{ t: 'img', a }]
  }
}

/** A picture with a side below this shows no words, so nobody is told any. */
const SMALL = 24

/** What is painted or drawn above and below a line would lie over the lines next to it. */
const isTall = (s) => ['padding-top', 'padding-bottom', 'border-top', 'border-bottom'].some((k) => px(s[k]) > 2)

/** A table, a section or a row with only what belongs in it: the rest gets a cell, or a browser would place it by rules of its own. */
function seated(name, c) {
  const fits = name === 'tr' ? (t) => isCell(t) : name === 'table' ? (t) => t === 'tr' || t === 'tbody' : (t) => t === 'tr'
  if (c.every((n) => fits(n.t))) return c
  const out = []
  let row = null
  let cell = null
  for (const n of c) {
    if (fits(n.t)) {
      row = cell = null
      out.push(n)
    } else if (typeof n !== 'string' || n.trim()) {
      const into = name === 'tr' ? out : (row ??= (out.push({ t: 'tr', c: [] }), out.at(-1).c))
      if (isCell(n.t)) {
        cell = null
        into.push(n)
      } else {
        cell ??= (into.push({ t: 'td', c: [] }), into.at(-1).c)
        cell.push(n)
      }
    }
  }
  return out
}

/**
 * Takes away what would make two cells lie over each other: one that is several rows high, and one of a later row that is several
 * columns wide. Answers how many cells the longest row has.
 */
function sideBySide(c) {
  /** By column: the first row where it is free again. */
  let free = []
  let row = 0
  let widest = 0
  let columns = 1
  // What the table is called comes first, wherever it was written: no cell above can reach into its row.
  const isCaption = (n) => n.t === 'tr' && n.c[0]?.a?.colspan === MAX_COLUMNS
  const captions = c.filter(isCaption)
  row = captions.length
  if (captions.length) c.splice(0, c.length, ...captions, ...c.filter((n) => !isCaption(n)))
  const place = (tr) => {
    let at = 0
    widest = Math.max(widest, tr.c.length)
    for (const cell of tr.c) {
      while (free[at] > row) at++
      const a = cell.a ?? {}
      let across = 1
      while (across < (a.colspan ?? 1) && at + across < MAX_COLUMNS && !(free[at + across] > row)) across++
      if (across < a.colspan) a.colspan = across
      if (a.colspan === 1) delete a.colspan
      if (at >= MAX_COLUMNS) delete a.rowspan
      else for (let k = 0; k < across; k++) free[at + k] = row + (a.rowspan ?? 1)
      if (cell.a && !Object.keys(a).length) delete cell.a
      at += across
    }
    columns = Math.max(columns, at)
    row++
  }
  let loose = false
  for (const n of c.slice(captions.length)) {
    if (n.t === 'tr') {
      if (!loose) free = []
      loose = true
      place(n)
    } else {
      loose = false
      free = []
      n.c.forEach(place)
    }
  }
  for (const { c: [cell] } of captions) {
    if (columns > 1) cell.a.colspan = columns
    else delete cell.a
  }
  return widest
}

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

/**
 * A plain text mail. The older mail at its end (`>` lines, "On … wrote:", Outlook's line) is folded, but not one that is passed on.
 * @param {string} raw @param {{ forwarded?: boolean }} [o] what the subject says
 */
export function plainTree(raw, { forwarded = false } = {}) {
  const text = new Blank().text(visible(raw.slice(0, 1_000_000).replace(/\r\n?/g, '\n')), { keep: true, size: TEXT_SIZE, line: TEXT_SIZE * LINE_HEIGHT })
  const lines = text.split('\n')
  let from = -1
  for (let k = lines.length - 1; k >= 0 && (!lines[k].trim() || /^\s*>/.test(lines[k])); k--) if (lines[k].trim()) from = k
  if (from > 0) {
    // "On Mon, Ann <ann@…> wrote:", which may be broken in two.
    let k = from - 1
    while (k >= 0 && !lines[k].trim()) k--
    if (k >= 0 && lines[k].length < 500 && /(wrote|schrieb|a écrit|escribió|пишет|написал\(?а?\)?)\s*:\s*$/i.test(lines[k])) {
      from = k > 0 && /^on\s/i.test(lines[k - 1]) && !/^on\s/i.test(lines[k]) ? k - 1 : k
    } else if (k >= 0 && FORWARD.test(lines[k].slice(0, 200))) from = -1
  }
  const outlook = lines.findIndex((l) => l.length < 200 && /^\s*-{2,20}\s*original message\s*-{2,20}\s*$/i.test(l))
  if (outlook >= 0 && (from < 0 || outlook < from)) from = outlook
  if (from <= 0 || forwarded || !lines.slice(0, from).some((l) => l.trim())) return cap(paragraphs(text))
  const rest = lines.slice(from)
  let start = rest.findIndex((l) => /^\s*>/.test(l))
  if (start < 0) start = 1
  const quoted = paragraphs(rest.slice(start).map((l) => l.replace(/^\s*> ?/, '')).join('\n'))
  const c = [...paragraphs(rest.slice(0, start).join('\n')), ...(quoted.length ? [{ t: 'blockquote', c: quoted }] : [])]
  return cap([...paragraphs(lines.slice(0, from).join('\n')), ...(c.length ? [{ t: 'details', c }] : [])])
}
const cap = (tree) => ({ tree: tree.slice(0, 5_000), cut: tree.length > 5_000 })
