// A reader of `inbox-feed` as docs/plugins/inbox-feed.md has it, for the tests of sources: what it checks and cuts, and how it
// follows a list. Inbox has its own; both are tested with examples.json.

const ID = /^[!#-[\]-~]+$/
const TIME = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,3})?Z$/
export const LIMITS = { page: 200, items: 1_000, changed: 100, id: 200, rev: 100, title: 300, preview: 400, name: 120, address: 254, place: 120, label: 40, labels: 8, person: 60, people: 20, text: 200, message: 1_048_576 }

const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v)
const isId = (v, max) => typeof v === 'string' && v.length <= max && ID.test(v)
const isTime = (v) => typeof v === 'string' && TIME.test(v) && !Number.isNaN(Date.parse(v))
const isDay = (v) => typeof v === 'string' && /^\d{4}-\d\d-\d\d$/.test(v) && !Number.isNaN(Date.parse(v))

/** One line, at most `max` long; '' for what is no text. */
function line(v, max) {
  if (typeof v !== 'string') return ''
  const text = v.toWellFormed().replace(/[\s\p{Cc}]+/gu, ' ').trim()
  return text.length <= max ? text : text.slice(0, /[\ud800-\udbff]/.test(text[max - 1]) ? max - 1 : max)
}
const lines = (v, max, each) => (Array.isArray(v) ? v.map((x) => line(x, each)).filter(Boolean).slice(0, max) : [])
const some = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== '' && !(Array.isArray(v) && !v.length)))

/** An item as a reader takes it, or `null` for one it leaves out. */
export function itemFrom(v) {
  if (!isObject(v) || !isId(v.id, LIMITS.id) || !isId(v.rev, LIMITS.rev) || !isTime(v.time) || ![true, false, null].includes(v.read)) return null
  const title = line(v.title, LIMITS.title)
  if (!title) return null
  const from = isObject(v.from) ? some({ name: line(v.from.name, LIMITS.name), address: line(v.from.address, LIMITS.address) }) : {}
  return some({
    id: v.id,
    rev: v.rev,
    title,
    time: v.time,
    read: v.read,
    preview: line(v.preview, LIMITS.preview),
    from: Object.keys(from).length ? from : undefined,
    to: ['direct', 'cc', 'group'].includes(v.to) ? v.to : undefined,
    mentionsMe: v.mentionsMe === true ? true : undefined,
    place: line(v.place, LIMITS.place),
    labels: lines(v.labels, LIMITS.labels, LIMITS.label),
  })
}

/** An event of a day, the same way. */
export function eventFrom(v) {
  if (!isObject(v) || !isId(v.id, LIMITS.id)) return null
  const title = line(v.title, LIMITS.title)
  const whole = isDay(v.start) && isDay(v.end)
  if (!title || !(whole || (isTime(v.start) && isTime(v.end))) || Date.parse(v.end) < Date.parse(v.start)) return null
  return some({ id: v.id, title, start: v.start, end: v.end, people: lines(v.people, LIMITS.people, LIMITS.person) })
}

export function stateFrom(v) {
  const o = isObject(v) ? v : {}
  const state = ['ok', 'signedOut', 'error'].includes(o.state) ? o.state : 'error'
  const until = state === 'error' && isTime(o.until) ? { until: o.until } : {}
  return { state, text: line(o.text, LIMITS.text), at: isTime(o.at) ? o.at : null, ...until, ...(isId(o.why, 40) ? { why: o.why } : {}) }
}

/** Follows a source's list: `call(method, args)` asks it, `event(name, data)` is what it sends. */
export class Reader {
  /** Items by id. */
  items = new Map()
  state = null
  bad = 0
  /** How often the whole list was read, and what broke the rules. */
  reads = 0
  broken = []
  #list = null
  #call
  #held = []
  #reading = null
  #again = false

  constructor(call) {
    this.#call = call
  }

  /** Until nothing is being read. */
  async settled() {
    while (this.#reading) await this.#reading
  }

  read() {
    this.#again = true
    this.#reading ??= this.#readOn().finally(() => (this.#reading = null))
    return this.#reading
  }

  async #readOn() {
    while (this.#again) {
      this.#again = false
      this.#held = []
      this.reads++
      let pages = []
      let after
      do {
        const page = this.#fits(await this.#call('snapshot', after === undefined ? {} : { after }))
        // The list changed: this is the first page of the new one.
        if (pages.length && page.list !== pages[0].list) pages = []
        pages.push(page)
        after = page.next
      } while (after !== undefined && pages.length < LIMITS.items / LIMITS.page)
      this.items.clear()
      this.bad = 0
      this.#list = pages[0].list
      this.state = stateFrom(pages.at(-1).state)
      for (const v of pages.flatMap((p) => p.items)) {
        const item = itemFrom(v)
        if (!item || this.items.has(item.id)) this.bad++
        else this.items.set(item.id, item)
      }
      for (const [name, data] of this.#held.splice(0)) this.#take(name, data)
    }
  }

  event(name, data) {
    this.#fits(data)
    if (name === 'sync') return void this.read()
    if (this.#reading) this.#held.push([name, data])
    else this.#take(name, data)
  }

  #take(name, { was, list, items = [], ids = [] }) {
    if (!(was < list)) this.broken.push(`${name}: was ${was}, list ${list}`)
    if (items.length > LIMITS.changed || ids.length > LIMITS.changed) this.broken.push(`${name}: too many`)
    if (this.#list === null || was > this.#list) return void this.read()
    if (list <= this.#list) return
    for (const v of items) {
      const item = itemFrom(v)
      if (item) this.items.set(item.id, item)
      else this.bad++
    }
    for (const id of ids) this.items.delete(id)
    this.#list = list
  }

  #fits(data) {
    const size = new TextEncoder().encode(JSON.stringify(data)).length
    if (size > LIMITS.message) this.broken.push(`a message of ${size} bytes`)
    return data
  }
}
