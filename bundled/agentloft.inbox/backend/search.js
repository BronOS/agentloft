// What the screen shows of the lists: which group an item is in, which ones the search finds, and a page of them.

import { line } from './items.js'

/** Of the largest items, 100 are half of what fits in one message. */
export const ROWS = 100
export const GROUPS = ['unread', 'snoozed', 'read']

const plain = (text) => text.normalize('NFKC').toLowerCase()

/** What is looked for, from what the person typed. */
export const wanted = (q) => plain(line(q, 200))

/** An item's texts, made once: an item that changed is another object. The line ends keep a search from running across two. */
const texts = new WeakMap()
const textOf = (item) => {
  let text = texts.get(item)
  if (text === undefined) {
    text = plain([item.title, item.preview, item.from?.name, item.from?.address, item.place, ...(item.labels ?? [])].filter(Boolean).join('\n'))
    texts.set(item, text)
  }
  return text
}
export const finds = (item, want) => !want || textOf(item).includes(want)

/** An item that has no read state is unread: nothing is hidden. A read one is read, also when it was put off before. */
export const groupOf = (item, snooze) => (item.read === true ? 'read' : snooze ? 'snoozed' : 'unread')

/** The newest first; the rest only makes the order the same every time. */
const parts = (r) => [r.time, r.source, r.id]
function order(a, b) {
  const [[at, ...as], [bt, ...bs]] = [a, b]
  if (at !== bt) return at < bt ? 1 : -1
  for (const [i, v] of as.entries()) if (v !== bs[i]) return v < bs[i] ? -1 : 1
  return 0
}

/**
 * A page of rows, and `next` when there are more: the place of its last row, so what changes in between neither repeats nor
 * skips another one.
 */
export function pageOf(rows, after) {
  // None of the three has a space in it.
  const from = typeof after === 'string' && after ? after.split(' ') : null
  const rest = rows.filter((r) => !from || order(parts(r), from) > 0).sort((a, b) => order(parts(a), parts(b)))
  const page = rest.slice(0, ROWS)
  return { rows: page, ...(rest.length > ROWS ? { next: parts(page.at(-1)).join(' ') } : {}) }
}
