// Made-up sources, and the sources of a project over them. The clock is node's own mock: `pass` lets time go by.
import { mock } from 'node:test'
import { Sources } from '../backend/sources.js'

export const START = Date.parse('2026-12-28T10:00:00.000Z')
export const item = (id, more = {}) => ({ id, rev: `${id}.1`, title: `Title ${id}`, time: new Date(START).toISOString(), read: false, ...more })
export const many = (n) => Array.from({ length: n }, (_, i) => item(`i${String(i).padStart(4, '0')}`))
export const fail = (code, more) => Object.assign(new Error('SECRET words of a mail'), { code, ...more })

export async function settle() {
  for (let n = 0; n < 30; n++) await new Promise(setImmediate)
}
export async function pass(ms) {
  await settle()
  // In steps, so that a timer set on the way runs too.
  for (let left = ms; left > 0; left -= 500) {
    mock.timers.tick(Math.min(left, 500))
    await settle()
  }
}

/** A source as the contract has it. A test puts another method in place of one of these to make it slow or lie. */
export class Made {
  list = START
  state = { state: 'ok', text: '', at: null }
  items = []
  calls = []
  projects = ['p']
  about = { name: 'Made', scope: 'All of it', gives: 'items', can: ['open', 'setRead', 'signIn'] }
  constructor(plugin, items = []) {
    this.plugin = plugin
    this.items = items
  }
  describe() {
    return this.about
  }
  snapshot({ after }) {
    const [list, from] = (after ?? '').split('.').map(Number)
    const start = list === this.list ? from : 0
    const end = start + 200
    return { list: this.list, total: this.items.length, items: this.items.slice(start, end), ...(end < this.items.length ? { next: `${this.list}.${end}` } : {}), state: this.state }
  }
  setRead({ ids, read }) {
    this.put(this.items.filter((i) => ids.includes(i.id)).map((i) => ({ ...i, read })))
    return { done: ids, refused: [] }
  }
  open() {
    return null
  }
  signIn() {
    return { started: true, state: this.state }
  }
  emit(event, data) {
    for (const p of this.projects) this.world?.event(this.plugin, p, event, JSON.parse(JSON.stringify(data)))
  }
  /** New or changed ones, in the list and as an event. */
  put(items, told = true) {
    const ids = new Set(items.map((i) => i.id))
    this.items = [...items, ...this.items.filter((i) => !ids.has(i.id))]
    const was = this.list++
    if (told) this.emit('items', { was, list: this.list, items })
  }
  drop(ids, told = true) {
    this.items = this.items.filter((i) => !ids.includes(i.id))
    const was = this.list++
    if (told) this.emit('gone', { was, list: this.list, ids })
  }
  sync(state = this.state) {
    this.state = state
    this.emit('sync', { list: this.list, state })
  }
}

/** `sources.js` over made-up ones, on in the project `p`. */
export async function world(...made) {
  const w = { on: made, changed: 0 }
  w.sources = new Sources({
    collect: async (project) => w.on.filter((m) => m.projects.includes(project)).map((m) => ({ plugin: m.plugin, version: '1.0' })),
    call: async (project, plugin, method, args, options) => {
      const m = w.on.find((x) => x.plugin === plugin && x.projects.includes(project))
      if (!m) throw fail('refused', { reason: 'noProvider' })
      m.calls.push({ method, args, options })
      // As agentloft: what is not answered in time ends.
      const late = new Promise((_, no) => setTimeout(() => no(fail('timeout')), options.timeoutMs))
      return JSON.parse(JSON.stringify(await Promise.race([(async () => await m[method](args))(), late])))
    },
    changed: () => w.changed++,
  })
  for (const m of made) m.world = w.sources
  w.ids = (plugin = made[0].plugin) => w.sources.get(plugin)?.items().map((i) => i.id).sort()
  w.sources.projects([...new Set(made.flatMap((m) => m.projects))])
  void w.sources.run()
  await settle()
  return w
}

/** Each test has its own clock. */
export const clock = (t) => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: START })
  t.after(() => mock.timers.reset())
}
/** A promise and how to end it. */
export const gate = () => Promise.withResolvers()
