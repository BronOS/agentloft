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
 * Finds each quote in the text nodes, in order: its first match that no earlier mark overlaps.
 * @param {readonly string[]} texts the reply's text nodes, in document order
 * @param {readonly (string | undefined)[]} quotes one a note; none for a note on the whole reply
 * @returns {{ found: boolean[], byNode: Map<number, { note: number, from: number, to: number, last: boolean }[]> }}
 *   `byNode`: the segments to wrap in each text node, in order; `last` is a note's final segment, where its number goes
 */
export function placeMarks(texts, quotes) {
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
  /** @type {[number, number][]} */
  const taken = []
  const found = []
  const byNode = new Map()
  quotes.forEach((quote, note) => {
    const q = typeof quote === 'string' ? [...quote].filter((c) => !skipped(c)).join('') : ''
    let at = q ? flat.indexOf(q) : -1
    while (at >= 0 && taken.some(([a, b]) => at < b && a < at + q.length)) at = flat.indexOf(q, at + 1)
    found.push(at >= 0)
    if (at < 0) return
    taken.push([at, at + q.length])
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
