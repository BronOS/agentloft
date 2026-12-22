// Where the page marks each noted passage in the drawn reply, kept apart from the DOM so it is tested alone. A quote is
// found by its characters, spaces ignored: a selection puts a newline between blocks that the drawn text does not
// have, and the reply's own spaces may differ from the quote's.

/** Characters a note may have; the counter shows from 90% of it. */
export const NOTE_MAX = 4000
const COUNT_FROM = 3600

/** A space, as the quote of a selection collapses it: the same class both ways, or such a quote shows unmarked. */
const SPACE = /\s/
/**
 * A control character the send gate refuses (ESC, DEL, a C1, a C0 other than the spaces tab, newline, CR, VT and FF):
 * a quote drops it, or every send of the reply's notes would be refused.
 */
const CONTROL = /[\u0000-\u0008\u000e-\u001f\u007f-\u009f]/
const CONTROLS = new RegExp(CONTROL.source, 'g')
/** What finding a quote skips: the spaces it collapses and the controls it drops. */
const skipped = (c) => SPACE.test(c) || CONTROL.test(c)

/**
 * How many characters of `text` finding a quote counts (in UTF-16 units, as the search's indexes): where a selection
 * starts, in the terms `placeMarks` takes.
 */
export function flatLength(text) {
  let n = 0
  for (let i = 0; i < text.length; i++) if (!skipped(text[i])) n++
  return n
}

/**
 * Finds each quote in the text nodes: where it was selected when it is still there and free, else its first match that
 * no other mark overlaps. Notes with their place are placed first, then the others in order.
 * @param {readonly string[]} texts the reply's text nodes, in document order
 * @param {readonly (string | undefined)[]} quotes one a note; none for a note on the whole reply
 * @param {readonly (number | undefined)[]} [starts] where each note's passage was selected, as `flatLength` counts
 * @returns {{ found: boolean[], byNode: Map<number, { note: number, from: number, to: number, last: boolean }[]> }}
 *   `byNode`: the segments to wrap in each text node, in order; `last` is a note's final segment, where its number goes
 */
export function placeMarks(texts, quotes, starts = []) {
  // The text without spaces, and where each of its characters is.
  let flat = ''
  const total = texts.reduce((n, t) => n + t.length, 0)
  const nodeAt = new Int32Array(total)
  const offAt = new Int32Array(total)
  let n = 0
  texts.forEach((t, k) => {
    let run = ''
    for (let i = 0; i < t.length; i++) {
      if (skipped(t[i])) continue
      run += t[i]
      nodeAt[n] = k
      offAt[n++] = i
    }
    flat += run
  })
  const qs = quotes.map((quote) => (typeof quote === 'string' ? [...quote].filter((c) => !skipped(c)).join('') : ''))
  /** @type {[number, number][]} */
  const taken = []
  const free = (at, length) => !taken.some(([a, b]) => at < b && a < at + length)
  const atOf = qs.map(() => -1)
  qs.forEach((q, note) => {
    const at = starts[note]
    if (!q || !Number.isInteger(at) || at < 0 || !flat.startsWith(q, at) || !free(at, q.length)) return
    atOf[note] = at
    taken.push([at, at + q.length])
  })
  qs.forEach((q, note) => {
    if (!q || atOf[note] >= 0) return
    let at = flat.indexOf(q)
    while (at >= 0 && !free(at, q.length)) at = flat.indexOf(q, at + 1)
    if (at < 0) return
    atOf[note] = at
    taken.push([at, at + q.length])
  })
  const found = atOf.map((at) => at >= 0)
  const byNode = new Map()
  atOf.forEach((at, note) => {
    if (at < 0) return
    const q = qs[note]
    const first = nodeAt[at]
    const lastNode = nodeAt[at + q.length - 1]
    const segs = []
    for (let k = first; k <= lastNode; k++) {
      const from = k === first ? offAt[at] : 0
      const to = k === lastNode ? offAt[at + q.length - 1] + 1 : texts[k].length
      // A node between blocks with only spaces in it gets no mark.
      if (![...texts[k].slice(from, to)].some((c) => !skipped(c))) continue
      segs.push({ k, seg: { note, from, to, last: false } })
    }
    segs[segs.length - 1].seg.last = true
    for (const { k, seg } of segs) {
      const list = byNode.get(k) ?? []
      list.push(seg)
      list.sort((a, b) => a.from - b.from)
      byNode.set(k, list)
    }
  })
  return { found, byNode }
}

/**
 * The quote a selection makes: its text nodes' parts, a space between blocks, spaces collapsed, controls dropped.
 * @param {readonly { text: string, block: unknown }[]} parts
 */
export function quoteOf(parts) {
  let out = ''
  let block
  for (const p of parts) {
    if (out && p.block !== block) out += ' '
    out += p.text
    block = p.block
  }
  return out.replace(CONTROLS, '').replace(/\s+/g, ' ').trim()
}

/** What the counter under a note says: nothing until it nears the cap. */
export function counter(length) {
  return length >= COUNT_FROM ? `${length.toLocaleString('en')} / ${NOTE_MAX.toLocaleString('en')}` : ''
}
