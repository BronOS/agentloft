// The whole source on this computer: the plugin's account, list and feed as they are, over the stand-in mailbox
// (testkit/google/mailbox.js), with a clock the test moves and a reader that follows as Inbox does (testkit/inbox-feed/reader.js).
import { Mailbox } from '../../../testkit/google/mailbox.js'
import { Reader } from '../../../testkit/inbox-feed/reader.js'
import { call } from '../backend/http.js'
import { Mails } from '../backend/mails.js'
import { Source } from '../backend/source.js'
import { ID, rig } from './rig.mjs'

export const START = Date.parse('2026-12-28T12:00:00Z')
export const MINUTE = 60_000
export const DAY = 86_400_000

/** A clock that stands still until a test moves it. */
export class Clock {
  wall = START
  run = 0
  timers = new Set()
  now = () => this.wall
  steady = () => this.run
  after(ms, then) {
    const timer = { at: this.run + ms, then }
    this.timers.add(timer)
    return () => this.timers.delete(timer)
  }
  /** Goes to the next timer, but no further than `end`. Answers whether there was one. */
  next(end) {
    const timer = [...this.timers].filter((t) => t.at <= end).sort((a, b) => a.at - b.at)[0]
    const to = timer?.at ?? end
    this.wall += Math.max(to - this.run, 0)
    this.run = Math.max(to, this.run)
    if (timer) this.timers.delete(timer)
    timer?.then()
    return Boolean(timer)
  }
}

/** `ctx.storage.app`, in memory: copies in and out, 1 MiB a value. `fail(op, key)` throws where a test wants it. */
export class Store {
  data = new Map()
  did = []
  fail = () => {}
  async #do(op, key, work) {
    this.did.push(`${op} ${key}`)
    this.fail(op, key)
    return work()
  }
  get = (k) => this.#do('get', k, () => (this.data.has(k) ? { value: JSON.parse(this.data.get(k)), revision: 1 } : null))
  set = (k, v) =>
    this.#do('set', k, () => {
      const json = JSON.stringify(v)
      if (new TextEncoder().encode(json).length > 1_048_576) throw new Error('tooLarge')
      this.data.set(k, json)
    })
  delete = (k) => this.#do('delete', k, () => void this.data.delete(k))
  list = ({ prefix = '' } = {}) => this.#do('list', prefix, () => ({ keys: [...this.data.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key })) }))
}

/** A message as Gmail gives it. `ago`: minutes before START. */
export const message = (id, { ago = 60, from = 'Mira <mira@harbor.example>', to = 'sam@harbor.example', subject = `Subject ${id}`, labels = ['INBOX'], text = `Text of ${id}`, ...more } = {}) => ({
  id,
  labelIds: labels,
  snippet: text,
  internalDate: String(START - ago * MINUTE),
  payload: {
    mimeType: 'text/plain',
    headers: Object.entries({ From: from, To: to, Subject: subject }).map(([name, value]) => ({ name, value })),
    body: { data: Buffer.from(text).toString('base64url') },
  },
  ...more,
})
/** A thread of one message. */
export const thread = (id, o) => ({ id, messages: [message(id, o)] })
export const unread = ['INBOX', 'UNREAD']

const worlds = new Map()
// http.js calls it with the token of the world it is for, so what an earlier test left running stays in its own.
globalThis.fetch = (url, init) => worlds.get(/AT-(\w+)/.exec(init.headers.authorization)[1])(url, init)

let count = 0
export function world({ mailbox = new Mailbox(), values = {}, store = new Store(), kept = { clientId: ID, grant: 'G-1', email: 'sam@harbor.example', owner: 'O-0' }, projects = ['p1'], clock = new Clock(), quota = 6_000 } = {}) {
  const token = `w${++count}`
  const r = rig({ kept })
  const w = {
    r,
    mailbox,
    store,
    clock,
    /** Requests to Gmail: { name, id, at }. */
    asked: [],
    /** Before and after the mailbox answers: a test waits there, or answers itself. */
    before: async () => {},
    after: async () => {},
    /** What went out: { project, event, data }. */
    events: [],
    onEmit: () => {},
    warned: [],
    problems: 0,
    values: { from: 'inbox', label: '', days: '7', minutes: 2, fullText: true, ...values, clientId: ID },
  }
  mailbox.now = clock.now
  mailbox.email ||= 'sam@harbor.example'
  // Google's own unless a test says otherwise.
  mailbox.quota = quota
  Object.defineProperty(r, 'now', { get: clock.now })
  r.refresh = async () => r.token(`AT-${token}`)
  worlds.set(token, async (url, init) => {
    const u = new URL(url)
    const part = /attachments\/(.+)$/.exec(u.pathname)?.[1]
    const [, id, modify] = /threads\/([^/]+)(\/modify)?$/.exec(u.pathname) ?? []
    const call = { name: part ? 'attachment' : modify ? 'modify' : id ? (u.searchParams.get('format') === 'full' ? 'whole' : 'thread') : u.pathname.split('/').at(-1), id: id ?? part, at: clock.run, body: init.body, page: u.searchParams.get('pageToken') }
    w.asked.push(call)
    const instead = await w.before({ ...call, url, init })
    init.signal?.throwIfAborted()
    const answer = instead ?? mailbox.answer(url, init)
    const later = await w.after({ ...call, init, answer })
    init.signal?.throwIfAborted()
    return later ?? answer
  })
  r.gmail = (token, name, signal, args, o) => call(name, args, { ...o, token, signal })
  // The opened mails, and what agentloft is asked for them.
  w.web = async () => ({ status: 404, bytes: new Uint8Array() })
  w.fetched = []
  w.labels = new Map()
  w.mails = new Mails({
    account: r.account,
    source: () => w.source,
    time: clock,
    fetchPublic: async (url, o) => (w.fetched.push(url), w.web(url, o)),
    put: async (bytes, type) => ({ $blob: `${type}/${bytes.length}` }),
    label: (placement, state) => void w.labels.set(placement, state),
  })
  /** A window that shows a thread, with what it was told. */
  w.page = (id, { instance = `i${++count}`, placement = instance } = {}) => {
    const page = { instance, placement, told: [], post: async (m) => void page.told.push(JSON.parse(JSON.stringify(m))) }
    page.head = () => page.told.findLast((m) => m.head)?.head ?? page.first
    page.first = JSON.parse(JSON.stringify(w.mails.hello(page, id, r.account.owner)))
    return page
  }
  w.source = new Source({
    account: r.account,
    mails: w.mails,
    storage: store,
    emit: async (project, event, data) => {
      await w.onEmit(project, event, data)
      const copy = JSON.parse(JSON.stringify(data))
      w.events.push({ project, event, data: copy })
      w.readers[project]?.event(event, copy)
    },
    time: clock,
    warn: (what) => w.warned.push(what),
    changed: () => w.problems++,
    refusal: (code, message, more = {}) => Object.assign(new Error(message), { code, ...more }),
    random: () => 0,
  })
  r.changed = () => (w.source.accountChanged(), w.mails.accountChanged())
  r.held = (ms) => w.source.hold(ms)
  w.readers = Object.fromEntries(projects.map((p) => [p, new Reader(async (_, args) => JSON.parse(JSON.stringify(w.source.snapshot(args))))]))
  w.reader = w.readers[projects[0]]
  /** Until nothing moves any more without the clock. */
  w.settle = async () => {
    for (let still = 0, was = ''; still < 5; ) {
      for (let n = 0; n < 5; n++) await new Promise(setImmediate)
      const now = [w.asked.length, store.did.length, w.events.length, clock.timers.size].join()
      still = now === was ? still + 1 : 0
      was = now
    }
  }
  /** Lets time pass. */
  w.pass = async (ms) => {
    const end = clock.run + ms
    await w.settle()
    while (clock.next(end)) await w.settle()
  }
  /** Until the list is no longer in doubt after news: from here on only the regular looks are left. */
  w.calm = () => w.pass(90_000)
  w.set = (more) => {
    Object.assign(w.values, more)
    w.source.settings(w.values)
  }
  w.begin = async () => {
    r.values = w.values
    r.account.settings(w.values)
    w.source.settings(w.values)
    await r.account.start()
    await w.source.start()
    w.source.projects(projects)
    await w.settle()
  }
  /** The same computer and mailbox after a stop. */
  w.again = async ({ stop = true } = {}) => {
    if (stop) await w.source.stop()
    const next = new Clock()
    next.wall = clock.wall
    return world({ mailbox, store, values: w.values, kept: JSON.parse(r.kept), projects, clock: next, quota })
  }
  w.names = () => w.asked.map((a) => a.name)
  w.count = (name) => w.asked.filter((a) => a.name === name).length
  w.item = (id) => w.reader.items.get(id)
  return w
}

/** A gate: `await gate` waits until `gate.open()`. */
export function gate() {
  let open
  const g = new Promise((go) => (open = go))
  return Object.assign(g, { open })
}
