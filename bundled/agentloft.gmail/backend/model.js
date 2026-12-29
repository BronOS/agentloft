// From Gmail's threads to the feed's items. What is kept of a thread is what its item shows, and nothing more: no recipients, no
// other messages, no text. All of it was written by strangers: whatever is missing, broken or huge costs that thread alone.
//
// The shapes: https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.threads and …/users.messages. The limits
// are the feed's: docs/plugins/inbox-feed.md.

import { decode } from './entities.js'
import { decodeWords } from './mime.js'

/** In UTF-16 units. */
export const MAX = { id: 200, rev: 100, title: 300, preview: 400, name: 120, address: 254, place: 120, label: 40, labels: 8, text: 200 }
/** Longer than any header a person reads, and short enough for whatever looks at each character. */
const HEADER = 2_000
/** Of a header with addresses. */
const LONGEST = 100_000
const MESSAGES = 1_000

/** Labels of Gmail's own that say something to a person: https://developers.google.com/workspace/gmail/api/guides/labels */
const NAMES = {
  IMPORTANT: 'Important',
  STARRED: 'Starred',
  CATEGORY_SOCIAL: 'Social',
  CATEGORY_PROMOTIONS: 'Promotions',
  CATEGORY_UPDATES: 'Updates',
  CATEGORY_FORUMS: 'Forums',
}

/**
 * One line of text at most `max` long. Out goes what draws nothing: control and format characters (direction marks, zero-width
 * spaces, which mails pad their first line with), but for the joiners between two letters or emoji. Never half a character.
 */
export function clean(value, max) {
  if (typeof value !== 'string') return ''
  const line = value
    // Before the work on each character: nothing here grows a text.
    .slice(0, max * 8)
    .toWellFormed()
    .replace(/[\s\p{Cc}\u2800\u3164\uffa0]+/gu, ' ')
    .replace(/(?<![^\s\p{Cf}])[\u200c\u200d]|[\u200c\u200d](?![^\s\p{Cf}])/gu, '')
    .replace(/(?![\u200c\u200d])[\p{Cf}\u034f\u115f\u1160\u17b4\u17b5\u180b-\u180f]/gu, '')
    .replace(/ {2,}/g, ' ')
    .trim()
  return cut(line, max)
}

/** At most `max` long, with an ellipsis when something is gone. */
export function cut(text, max) {
  if (text.length <= max) return text
  const end = /[\ud800-\udbff]/.test(text[max - 2]) ? max - 2 : max - 1
  return `${text.slice(0, end).trimEnd()}…`
}

function headers(message, name) {
  const all = message?.payload?.headers
  return (Array.isArray(all) ? all : []).filter((h) => typeof h?.name === 'string' && h.name.toLowerCase() === name && typeof h.value === 'string').map((h) => h.value)
}
const header = (message, name) => headers(message, name)[0] ?? ''

/**
 * The mailboxes of a From, To or Cc (https://www.rfc-editor.org/rfc/rfc5322#section-3.4): { name, address, odd }. One pass, for
 * a header may be as long as its sender likes. An address comes only from where a mail program takes it: from the one pair of
 * brackets, or from what stands alone. Never from a comment or a quoted name, and none when anything is left open or said twice:
 * then the mailbox is `odd`.
 */
function mailboxesOf(value) {
  const text = value.slice(0, LONGEST)
  const out = []
  let box = { name: [], bare: [], angles: [], after: false }
  let from = 0
  /** What stands from `from` up to `to`, outside everything else. */
  const plain = (to) => {
    const words = text.slice(from, to)
    box.name.push(words)
    box.bare.push(words)
    if (box.angles.length && words.trim()) box.after = true
  }
  const end = (open) => {
    const bare = box.bare.join('').trim()
    const name = box.name.join('').trim()
    const [angle, ...more] = box.angles
    const odd = open || more.length > 0 || box.after || (angle !== undefined && !addressIn(angle))
    const address = odd ? '' : addressIn(angle ?? bare)
    if (name || box.angles.length) out.push({ name: address && angle === undefined ? '' : name, address, odd, bare })
    box = { name: [], bare: [], angles: [], after: false }
  }
  let i = 0
  for (; i < text.length; i++) {
    const c = text[i]
    if (c !== '"' && c !== '(' && c !== '<' && c !== ',') continue
    plain(i)
    if (c === ',') end(false)
    else {
      const close = c === '"' ? endOfQuotes(i) : c === '(' ? endOfComment(i) : text.indexOf('>', i)
      if (close < 0) {
        // Left open: whatever comes after may be anything.
        box.name.push(text.slice(i))
        end(true)
        return out
      }
      if (c === '"') {
        box.name.push(text.slice(i + 1, close).replace(/\\(.)/gs, '$1'))
        // Not a part of an address that stands alone, nor of two words.
        box.bare.push('"')
        if (box.angles.length) box.after = true
      } else if (c === '(') {
        box.name.push(' ')
        box.bare.push(' ')
      } else box.angles.push(text.slice(i + 1, close))
      i = close
    }
    from = i + 1
  }
  plain(text.length)
  end(value.length > LONGEST)
  return out

  function endOfQuotes(at) {
    for (let k = at + 1; k < text.length; k++) {
      if (text[k] === '\\') k++
      else if (text[k] === '"') return k
    }
    return -1
  }

  function endOfComment(at) {
    let depth = 0
    for (let k = at; k < text.length; k++) {
      if (text[k] === '\\') k++
      else if (text[k] === '(') depth++
      else if (text[k] === ')' && --depth === 0) return k
    }
    return -1
  }
}

const ADDRESS = /^[^\s@<>()[\]\\:;,"\p{C}\p{DI}\u2800]+@[^\s@<>()[\]\\:;,"\p{C}\p{DI}\u2800]+$/u

/**
 * An address as it is written, or ''. Nothing of it is put right: what draws nothing, or is another letter in lower case, would
 * make it somebody else's.
 */
function addressIn(text) {
  const a = text.trim()
  if (a.length > MAX.address || !ADDRESS.test(a) || a.includes('=?')) return ''
  const low = a.replace(/[A-Z]+/g, (x) => x.toLowerCase())
  return low === a.toLowerCase().normalize('NFKC') ? low : ''
}

/**
 * Who a From names, as { name, address }. The name is whatever the sender wrote; the address is '' unless there is one and only
 * one, for rules are made of it.
 */
export function addressOf(value) {
  const all = mailboxesOf(value)
  const found = all.filter((m) => m.address)
  const [one] = found
  // `Wells, Dana <dana@…>`, with the quotes forgotten, is two by the rules.
  const sure = found.length === 1 && all.every((m) => m === one || (!m.odd && !m.bare.includes('@')))
  const name = all.map((m) => m.name || (sure ? '' : m.address)).filter(Boolean).join(', ').slice(0, HEADER)
  return { name: clean(decodeWords(name), MAX.name), address: sure ? one.address : '' }
}

/** The addresses of a To or Cc. */
export const addressesOf = (value) => mailboxesOf(value).flatMap((m) => (m.address ? [m.address] : []))

/** sam+shop@… is sam@…: Gmail delivers both to one mailbox. */
const plain = (address) => address.toLowerCase().replace(/\+[^@]*@/, '@')

/** Whether a mail is to the person, a copy for them, or came through a list or a group. */
function toWhom(message, me) {
  if (!me) return undefined
  const has = (name) => addressesOf(header(message, name)).some((a) => plain(a) === plain(me))
  return has('to') ? 'direct' : has('cc') ? 'cc' : 'group'
}

const labelsOf = (m) => (Array.isArray(m.labelIds) ? m.labelIds.filter((l) => typeof l === 'string') : [])

/**
 * What is kept of a thread: its item but for the place and the labels' names, with Gmail's own `history` to tell a change. `null`
 * for one with nothing to show. The newest message from somebody else speaks for the thread, so the person's own answer is no
 * news.
 * @param {any} thread as `threads.get` answers it @param {string} me the person's address
 */
export function keptOf(thread, me, history = '') {
  if (!isId(thread?.id) || !Array.isArray(thread.messages)) return null
  const messages = thread.messages
    .slice(-MESSAGES)
    .filter((m) => typeof m?.id === 'string' && isId(m.id))
    .map((m) => ({ m, labels: labelsOf(m), at: Number(m.internalDate) }))
    // A draft is nobody's mail yet, and what is thrown away is gone for the person.
    .filter((x) => !x.labels.some((l) => l === 'DRAFT' || l === 'TRASH' || l === 'SPAM'))
    .filter((x) => x.at > 0 && x.at < 8.64e15)
    .sort((a, b) => a.at - b.at)
  if (!messages.length) return null
  const mine = (x) => x.labels.includes('SENT') && !x.labels.includes('INBOX')
  const lead = messages.findLast((x) => !mine(x)) ?? messages.at(-1)
  // A mail has one From. Of two nobody knows which one counts, as of two addresses in one.
  const from = addressOf(headers(lead.m, 'from').join(', '))
  const kept = {
    id: thread.id,
    history,
    rev: lead.m.id,
    title: clean(decodeWords(header(lead.m, 'subject').slice(0, HEADER)), MAX.title) || 'No subject',
    time: new Date(lead.at).toISOString(),
    read: !messages.some((x) => x.labels.includes('UNREAD')),
    labels: [...new Set(messages.flatMap((x) => x.labels))].filter((l) => NAMES[l] || !/^[A-Z_]+$/.test(l)).slice(0, 50),
  }
  const preview = clean(typeof lead.m.snippet === 'string' ? decode(lead.m.snippet.slice(0, HEADER)) : '', MAX.preview)
  if (preview) kept.preview = preview
  if (from.name || from.address) kept.from = { ...(from.name ? { name: from.name } : {}), ...(from.address ? { address: from.address } : {}) }
  const to = toWhom(lead.m, me)
  if (to) kept.to = to
  return kept
}

export const isId = (id) => typeof id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(id)

/** Whether something read back from the storage is what `keptOf` made. */
export const isKept = (k) =>
  isId(k?.id) &&
  isId(k.rev) &&
  [k.title, k.time, k.history].every((v) => typeof v === 'string') &&
  !Number.isNaN(Date.parse(k.time)) &&
  typeof k.read === 'boolean' &&
  Array.isArray(k.labels)

/** The feed's item. `names`: the person's own labels, by id. */
export function itemOf({ history: _, labels, ...kept }, { read, place, names }) {
  const item = { ...kept, read, place: clean(place, MAX.place) }
  const own = new Set(labels.map((l) => clean(NAMES[l] ?? names.get(l), MAX.label)).filter((l) => l && l !== item.place))
  if (own.size) item.labels = [...own].slice(0, MAX.labels)
  return item
}
