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
const RECIPIENTS = 20_000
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

function header(message, name) {
  const all = message?.payload?.headers
  const found = Array.isArray(all) ? all.find((h) => typeof h?.name === 'string' && h.name.toLowerCase() === name) : null
  return typeof found?.value === 'string' ? found.value : ''
}

/** `"Mira" <mira@harbor.example>`, `mira@harbor.example`, or whatever is there, as { name, address }. */
export function addressOf(value) {
  const text = value.slice(0, HEADER).trim()
  const open = text.lastIndexOf('<')
  const close = open < 0 ? -1 : text.indexOf('>', open)
  const inside = close < 0 ? text : text.slice(open + 1, close)
  const address = /^[^\s@<>"]+@[^\s@<>"]+$/.test(inside.trim()) ? inside.trim().toLowerCase() : ''
  let name = close < 0 ? (address ? '' : text) : text.slice(0, open).trim()
  if (name.length > 1 && name.startsWith('"') && name.endsWith('"')) name = name.slice(1, -1).replace(/\\(.)/g, '$1')
  return { name: clean(decodeWords(name), MAX.name), address: address.length <= MAX.address ? clean(address, MAX.address) : '' }
}

/** The addresses of a To or Cc, split at the commas that are in no quotes and no brackets. */
export function addressesOf(value) {
  const text = value.slice(0, RECIPIENTS)
  const out = []
  let start = 0
  let quoted = false
  let bracket = false
  for (let i = 0; i <= text.length; i++) {
    const c = text[i]
    if (c === '\\' && quoted) i++
    else if (c === '"') quoted = !quoted
    else if (!quoted && c === '<') bracket = true
    else if (!quoted && c === '>') bracket = false
    else if (c === undefined || (c === ',' && !quoted && !bracket)) {
      const { address } = addressOf(text.slice(start, i))
      if (address) out.push(address)
      start = i + 1
    }
  }
  return out
}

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
  const from = addressOf(header(lead.m, 'from'))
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
