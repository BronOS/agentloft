// What a source says, checked and cut as docs/plugins/inbox-feed.md has it: a source is another plugin, and the texts in it were
// written by strangers. What comes out of here holds the listed fields only, within their limits.

const ID = /^[!#-[\]-~]+$/
const TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,3})?Z$/
export const LIMITS = { page: 200, items: 1_000, changed: 100, after: 100, name: 200 }
const METHODS = ['open', 'setRead', 'content', 'signIn']

export const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v)
export const isId = (v, max = 200) => typeof v === 'string' && v.length <= max && ID.test(v)
export const isTime = (v) => typeof v === 'string' && TIME.test(v) && !Number.isNaN(Date.parse(v))

/** One line, at most `max` long and never cut through a character; '' for what is no text. */
export function line(v, max) {
  if (typeof v !== 'string') return ''
  const text = v.toWellFormed().replace(/[\s\p{Cc}]+/gu, ' ').trim()
  return text.length <= max ? text : text.slice(0, /[\ud800-\udbff]/.test(text[max - 1]) ? max - 1 : max)
}

/** Without the fields that say nothing. */
const some = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== ''))

/**
 * @typedef {{ id: string, rev: string, title: string, time: string, read: boolean | null, preview?: string,
 *   from?: { name?: string, address?: string }, to?: string, mentionsMe?: true, place?: string, labels?: string[] }} Item
 */

/** An item as Inbox takes it, or `null` for one it leaves out. */
export function itemFrom(v) {
  if (!isObject(v) || !isId(v.id) || !isId(v.rev, 100) || !isTime(v.time) || ![true, false, null].includes(v.read)) return null
  const title = line(v.title, 300)
  if (!title) return null
  const from = isObject(v.from) ? some({ name: line(v.from.name, 120), address: line(v.from.address, 254) }) : {}
  const labels = Array.isArray(v.labels) ? v.labels.map((l) => line(l, 40)).filter(Boolean).slice(0, 8) : []
  return some({
    id: v.id,
    rev: v.rev,
    title,
    time: v.time,
    read: v.read,
    preview: line(v.preview, 400),
    from: Object.keys(from).length ? from : undefined,
    to: ['direct', 'cc', 'group'].includes(v.to) ? v.to : undefined,
    mentionsMe: v.mentionsMe === true ? true : undefined,
    place: line(v.place, 120),
    labels: labels.length ? labels : undefined,
  })
}

export function stateFrom(v) {
  const o = isObject(v) ? v : {}
  const state = ['ok', 'signedOut', 'error'].includes(o.state) ? o.state : 'error'
  const until = state === 'error' && isTime(o.until) ? { until: o.until } : {}
  return { state, text: line(o.text, 200), at: isTime(o.at) ? o.at : null, ...until, ...(isId(o.why, 40) ? { why: o.why } : {}) }
}

/** What `describe` said. A source without a name of its own goes by its plugin's id. */
export function describeFrom(v, plugin) {
  const o = isObject(v) ? v : {}
  return {
    name: line(o.name, LIMITS.name) || plugin,
    scope: line(o.scope, LIMITS.name),
    gives: o.gives === 'events' ? 'events' : 'items',
    can: Array.isArray(o.can) ? METHODS.filter((m) => o.can.includes(m)) : [],
  }
}
