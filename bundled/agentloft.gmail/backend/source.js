// Gmail as a source of Inbox (docs/plugins/inbox-feed.md): it looks at the mailbox now and then, holds the list, and answers for it.
//
// - One loop does all the looking, so looks never pile up: the next one is due so long after the last one ended. Signed out it
//   waits for a sign-in, with no timer at all. What Gmail refuses makes it wait longer each time.
// - What it holds belongs to one account (`account.owner`). When that changes the list is gone at once, here and then in the
//   storage; what was asked for the old account ends as `cancelled`, and its answer goes nowhere.
// - What Gmail said last (`#box`) and the person's marks on their way (`readstate.js`) are two things: an item shows the mark,
//   and a look changes what is under it.

import { Feed } from './feed.js'
import { GmailError } from './http.js'
import { Keep } from './keep.js'
import { background, CEILING, lanes, Latch, Pace, UNITS } from './limit.js'
import { messageText } from './mime.js'
import { cut, isKept, itemOf, keptOf, MAX } from './model.js'
import { poll } from './poll.js'
import { Marks } from './readstate.js'
import { say } from './words.js'

const MINUTE = 60_000
/** Every so many looks the whole list, and at the first after a start: a thread leaves it by its age, without a change at Gmail. */
const WHOLE_EVERY = 10
/** The first wait after a failure, doubled each time up to the last one. Google asks for a second at least, then more each time:
 * https://developers.google.com/workspace/gmail/api/guides/handle-errors#exponential-backoff */
const RETRY = { network: 30_000, busy: MINUTE, other: 5 * MINUTE }
const RETRY_MAX = { network: 10 * MINUTE, busy: 60 * MINUTE, other: 60 * MINUTE }
/** A mark nobody knows the end of is looked up this soon. */
const SOON_MS = 10_000
const KEEP_AFTER_MS = 2_000
const SHOW_EVERY_MS = 500
export const MOST_IDS = 100
/** A mail's text: the whole thread at once, so few at a time. */
const TEXT = { aMinute: 20, part: 10_000, all: 50_000, bytes: 32 * 1024 * 1024, timeoutMs: 30_000 }

/** While one of these is wrong no mail comes; any other is about a sign-in beside the one that works. */
const STOPS = new Set(['apiOff', 'noAccess', 'refused', 'wait', 'network', 'odd', 'locked'])

/** Why a mark or a text failed, as the contract's reasons. */
const FAILED = {
  notFound: ['notFound', 'It is no longer in Gmail.'],
  cancelled: ['signedOut', 'Gmail was signed out meanwhile.'],
  busy: ['busy', 'Gmail asks to wait. Try again in a few minutes.'],
  network: ['offline', 'Gmail cannot be reached.'],
}
const whyOf = (e) => {
  if (e?.name === 'AccountError' && e.why === 'network') return FAILED.network
  if (e?.name === 'AccountError') return [e.why === 'locked' || e.why === 'refused' ? 'refused' : 'signedOut', e.message]
  return FAILED[e?.kind] ?? ['refused', 'Gmail did not do it.']
}

/** The settings that say which mail, from what is saved. */
export function scopeOf(values) {
  const from = ['primary', 'label'].includes(values?.from) ? values.from : 'inbox'
  const label = from === 'label' && typeof values.label === 'string' ? values.label.trim().slice(0, 300) : ''
  return { from, label, days: [3, 7, 30].includes(Number(values?.days)) ? Number(values.days) : 7 }
}
const placeOf = (scope) => (scope.from === 'label' ? scope.label : 'Inbox')
/** In words: "Inbox, Primary only, last 7 days". */
export function scopeText(scope) {
  const what = { inbox: 'Inbox', primary: 'Inbox, Primary only', label: `Label “${cut(scope.label, 80)}”` }[scope.from]
  return `${what}, last ${scope.days} days`
}
const cancelled = () => new GmailError('cancelled', 'It was given up.')
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)

export class Source {
  #o
  #own = background()
  #pace
  #latch
  #keepLatch
  #feed
  #keep
  #marks
  #oneText = lanes(1)
  #fourMarks = lanes(4)
  #texts = []

  /** Whose list this is: `undefined` before the first look at the account. */
  #owner
  #settings = null
  /** By thread id, as `keptOf` has them: what Gmail said last. */
  #box = new Map()
  #names = new Map()
  /** The scope the list was read with, which may not be the one wanted now. */
  #scope = null
  #since = null
  #at = null
  #capped = false
  /** Read for the first time, and not to the end yet. */
  #filling = false
  /** `noLabel` or `pickLabel`. */
  #problem = null

  /** Rounds that make one look: where the first one began, and the threads read since. */
  #cycle = null
  /** Threads whose read state came beside a mark, to be read again whatever the list says; and those that cannot be read, with
   * the history that was read. */
  #doubt = new Set()
  #spoiled = new Map()
  #looks = 0
  #force = true
  #due = 0
  #failed = 0
  #looking = null
  #unkept = false
  #wasSignedIn = false

  /**
   * @param {{ account: import('./account.js').Account, storage: object, emit: (project: string, event: string, data: object) => Promise<void>,
   *   time: import('./limit.js').Time, warn: (what: string) => void, changed: () => void,
   *   refusal: (code: string, message: string, more?: object) => Error, random?: () => number }} o
   *   `refusal` makes the errors a caller gets; `changed` is told when `problem` may be another
   */
  constructor(o) {
    this.#o = { random: Math.random, ...o }
    const { time, emit, storage, warn } = this.#o
    this.#pace = new Pace(time)
    this.#latch = new Latch(time)
    this.#keepLatch = new Latch(time)
    this.#keep = new Keep({ store: storage, time, warn })
    this.#feed = new Feed({ emit, time, state: { state: 'signedOut', text: '', at: null } })
    this.#marks = new Marks({
      send: (id, read) => this.#fourMarks(() => this.#ask('setUnread', { thread: id, unread: !read }, { ceiling: CEILING.mark })),
      done: (id, read) => {
        const kept = this.#box.get(id)
        if (kept) this.#box.set(id, { ...kept, read })
      },
      changed: () => this.#show(),
    })
  }

  /** Starts, and answers once what was kept is there. Call it where no handler runs, after the account has started. */
  async start() {
    await this.#adopt()
    void this.#feed.run()
    void this.#lookOn()
    void this.#keepOn()
  }

  // What it is told

  /** The account may be another, or have another problem. */
  accountChanged() {
    // Before anything is waited for: nothing of the old account is shown from here on.
    const { account } = this.#o
    if (this.#owner !== undefined && account.owner !== this.#owner) this.#clear()
    // What the last sign-in was refused is not held against a new one.
    if (account.signedIn && !this.#wasSignedIn) this.#due = this.#failed = 0
    this.#wasSignedIn = account.signedIn
    this.#tell()
    this.#latch.wake()
  }

  settings(values) {
    const next = {
      scope: scopeOf(values),
      every: Math.min(Math.max(Number(values?.minutes) || 2, 1), 60) * MINUTE,
      fullText: values?.fullText !== false,
    }
    const was = this.#settings
    this.#settings = next
    if (was && was.fullText !== next.fullText) this.#feed.sync()
    if (was && same(was.scope, next.scope) && was.every === next.every) return
    if (!was || !same(was.scope, next.scope)) {
      this.#setProblem(null)
      this.again()
    } else this.#due = Math.min(this.#due, this.#o.time.steady() + next.every)
    this.#latch.wake()
  }

  projects(ids) {
    this.#feed.on(ids)
  }

  /** Looks at all of it now, or as soon as Gmail lets it. */
  again() {
    this.#force = true
    this.#cycle = null
    this.#due = 0
    this.#looking?.abort()
    this.#latch.wake()
  }

  /** Keeps what is not kept yet: the plugin stops. */
  async stop() {
    this.#looking?.abort()
    await this.#keepNow()
  }

  /** What is wrong with which mail is taken, in words for the settings page. */
  get problem() {
    return this.#problem && say(this.#problem, { label: this.#settings?.scope.label })
  }

  // The contract

  describe() {
    const s = this.#o.account.status()
    return {
      name: 'Gmail',
      scope: scopeText(this.#scope ?? this.#settings?.scope ?? scopeOf()),
      gives: 'items',
      can: ['setRead', ...(this.#settings?.fullText ? ['content'] : []), ...(s.hasClient ? ['signIn'] : [])],
    }
  }

  snapshot(args) {
    const after = args?.after
    if (after !== undefined && after !== null && typeof after !== 'string') {
      throw this.#o.refusal('badParams', 'after is what a page gave as next')
    }
    return this.#feed.page(after)
  }

  async setRead(args) {
    const { ids, read } = args ?? {}
    if (!Array.isArray(ids) || !ids.length || ids.length > MOST_IDS || !ids.every((i) => typeof i === 'string')) {
      throw this.#o.refusal('badParams', `ids are 1 to ${MOST_IDS} ids of items`)
    }
    if (typeof read !== 'boolean') throw this.#o.refusal('badParams', 'read is true or false')
    if (this.#marks.full) throw this.#o.refusal('limited', 'Too many marks are on their way to Gmail.', { retryMs: 10_000 })
    const done = []
    const refused = []
    const one = async (id) => {
      try {
        if (!this.#box.has(id)) throw new GmailError('notFound', 'It is not in the list.')
        await this.#own(() => this.#marks.set(id, read))
        done.push(id)
      } catch (e) {
        if (e?.kind === 'network' || e?.kind === 'busy' || e?.kind === 'notFound') this.#lookSoon()
        const [reason, text] = whyOf(e)
        refused.push({ id, reason, text })
      }
    }
    await Promise.all([...new Set(ids)].map(one))
    return { done, refused }
  }

  /** What a mail says, message by message; `null` when it is not there, is another by now, or may not be given. */
  async content(args) {
    const { id, rev } = args ?? {}
    if (typeof id !== 'string' || typeof rev !== 'string') throw this.#o.refusal('badParams', 'id and rev are an item’s')
    const there = () => this.#settings?.fullText && this.#box.get(id)?.rev === rev
    if (!there()) return null
    const now = this.#o.time.steady()
    this.#texts = this.#texts.filter((at) => now - at < MINUTE)
    if (this.#texts.length >= TEXT.aMinute) {
      throw this.#o.refusal('limited', `At most ${TEXT.aMinute} texts a minute.`, { retryMs: Math.ceil(this.#texts[0] + MINUTE - now) })
    }
    this.#texts.push(now)
    const how = { ceiling: CEILING.text, units: UNITS.wholeThread, maxBytes: TEXT.bytes, timeoutMs: TEXT.timeoutMs }
    let thread
    try {
      thread = await this.#own(() => this.#oneText(() => this.#ask('thread', { thread: id, full: true }, how)))
    } catch (e) {
      if (e?.kind === 'notFound' || e?.kind === 'cancelled') return null
      const [reason, text] = whyOf(e)
      throw this.#o.refusal('unavailable', text, { reason, ...(e?.retryMs ? { retryMs: e.retryMs } : {}) })
    }
    // Switched off, signed out or answered meanwhile.
    if (!there()) return null
    return { rev, ...textsOf(thread) }
  }

  // The list

  /** What Inbox gets now, from what Gmail said and the marks on their way. */
  #show() {
    if (!this.#scope) return this.#feed.set([])
    const place = placeOf(this.#scope)
    this.#feed.set([...this.#box.values()].map((k) => itemOf(k, { read: this.#marks.of(k.id, k.read), place, names: this.#names })))
    this.#unkept = true
    this.#keepLatch.wake()
  }

  #tell() {
    this.#feed.tell(this.#state())
  }

  #state() {
    const { account } = this.#o
    const s = account.status()
    const at = this.#at
    const p = s.problem
    const waiting = 'Finish the sign-in in your browser.'
    const line = (state, text, why) => ({ state, text: cut(text, MAX.text), at, ...(why ? { why } : {}) })
    // The secret store is locked: whose list to show nobody knows.
    if (!account.signedIn && account.owner === undefined && p) return line('error', p.title, p.why)
    if (!account.signedIn) {
      if (s.state === 'waiting') return line('signedOut', waiting, 'waiting')
      if (p) return line('signedOut', p.title, p.why)
      return s.hasClient ? line('signedOut', 'Not signed in to Google.') : line('signedOut', 'Your Google app is not set up yet.', 'setUp')
    }
    if (p && STOPS.has(p.why)) return line('error', p.title, p.why)
    if (this.#problem) return line('error', this.problem.title, this.#problem)
    if (s.state === 'waiting') return line('ok', waiting, 'waiting')
    if (p) return line('ok', p.title, p.why)
    return line('ok', this.#filling ? 'Reading your mail for the first time.' : this.#capped ? 'Only the newest 1,000 are here.' : '')
  }

  #setProblem(why) {
    if (this.#problem === why) return
    this.#problem = why
    this.#tell()
    this.#o.changed()
  }

  /** The account is another: nothing of the last one stays. */
  #clear() {
    this.#looking?.abort()
    this.#owner = undefined
    this.#marks.clear()
    this.#box.clear()
    this.#names.clear()
    this.#doubt.clear()
    this.#spoiled.clear()
    this.#scope = this.#since = this.#at = this.#cycle = null
    this.#capped = this.#filling = this.#unkept = false
    this.#force = true
    this.#failed = this.#due = 0
    this.#problem = null
    this.#feed.set([])
    // In the storage too, whatever comes next.
    void this.#own(() => this.#keep.drop())
  }

  /** Takes up the account there is now, with what was kept of its list. */
  async #adopt() {
    const { account } = this.#o
    for (;;) {
      const owner = account.owner
      if (owner === undefined || owner === this.#owner) return
      const kept = await this.#keep.load(owner)
      if (account.owner !== owner) continue
      if (this.#owner !== undefined) this.#clear()
      this.#owner = owner
      if (kept) this.#take(kept)
      this.#tell()
      return
    }
  }

  #take({ head, entries }) {
    this.#feed.after(head.list)
    this.#scope = scopeOf(head.scope)
    this.#names = new Map(Array.isArray(head.names) ? head.names.filter((n) => Array.isArray(n) && n.every((x) => typeof x === 'string')) : [])
    this.#at = typeof head.at === 'string' ? head.at : null
    for (const k of entries.filter(isKept)) this.#box.set(k.id, k)
    this.#show()
    this.#unkept = false
  }

  // Looking

  async #lookOn() {
    const { account, time } = this.#o
    for (;;) {
      await this.#adopt()
      if (this.#owner === undefined || !account.signedIn || !this.#settings) {
        await this.#latch.wait()
        continue
      }
      const wait = Math.max(this.#due - time.steady(), this.#pace.held())
      if (wait > 0) {
        await this.#latch.wait(wait)
        continue
      }
      await this.#look()
    }
  }

  /** One look, and when the next one is due. Never rejects. */
  async #look() {
    const { time } = this.#o
    const { scope, every } = this.#settings
    const mine = (this.#looking = new AbortController())
    const force = this.#force || Boolean(this.#cycle) || this.#doubt.size > 0 || this.#looks + 1 >= WHOLE_EVERY || !same(scope, this.#scope)
    this.#force = false
    if (scope.from === 'label' && !scope.label) {
      this.#without('pickLabel', scope)
      this.#due = time.steady() + every
      return
    }
    const cycle = (this.#cycle ??= { since: undefined, seen: new Set() })
    const here = () => {
      if (mine.signal.aborted) throw cancelled()
    }
    try {
      const r = await poll({
        ask: async (name, args) => {
          const answer = await this.#ask(name, args, { ceiling: CEILING.list, signal: mine.signal })
          here()
          return answer
        },
        scope,
        since: this.#since,
        force,
        box: this.#listener(scope, cycle, mine.signal),
      })
      here()
      this.#failed = 0
      if (r.looked === 'noLabel') this.#without('noLabel', scope)
      else {
        this.#at = new Date(time.now()).toISOString()
        this.#setProblem(null)
        if (r.looked === 'history') {
          this.#cycle = null
          this.#looks++
          this.#since = r.since
        } else {
          // A thread is read once in all the rounds, so what changed since the first one is for the next look.
          cycle.since ??= r.since
          this.#capped = r.capped
          if (r.more) {
            this.#tell()
            this.#due = 0
            return
          }
          this.#since = cycle.since
          this.#cycle = null
          this.#filling = false
          this.#looks = 0
          this.#force = !r.whole
          this.#marks.forget()
        }
        this.#tell()
        this.#unkept = true
        this.#keepLatch.wake()
      }
      this.#due = Math.min(this.#due > time.steady() ? this.#due : Infinity, time.steady() + every)
    } catch (e) {
      // A look given up for another one, or for another account.
      if (mine.signal.aborted) return
      // What was read is kept, and the list tells the rest.
      this.#cycle = null
      this.#force ||= force
      this.#due = time.steady() + this.#waitAfter(e)
    } finally {
      if (this.#looking === mine) this.#looking = null
      this.#show()
    }
  }

  /** How long to leave Gmail alone after a failure: longer each time, a little different on each computer. */
  #waitAfter(e) {
    if (e?.kind === 'cancelled') return 1000
    const kind = e?.kind === 'network' || e?.why === 'network' ? 'network' : e?.kind === 'busy' ? 'busy' : 'other'
    const wait = Math.min(RETRY[kind] * 2 ** Math.min(this.#failed++, 10), RETRY_MAX[kind])
    return wait * (1 + this.#o.random() / 5)
  }

  /** What a look finds, as it comes. */
  #listener(scope, cycle, signal) {
    const needs = (id, history) => {
      if (cycle.seen.has(id)) return false
      if (this.#doubt.has(id)) return true
      if (this.#spoiled.has(id) && this.#spoiled.get(id) === history) return false
      const kept = this.#box.get(id)
      return !kept || !history || kept.history !== history
    }
    // Not after each thread: a full inbox would be an event for every mail.
    let shown = this.#o.time.steady()
    const showNow = () => {
      if (this.#o.time.steady() - shown < SHOW_EVERY_MS) return
      this.#show()
      shown = this.#o.time.steady()
    }
    const found = {
      labels: (all) => (this.#names = new Map(all.filter((l) => l.own).map((l) => [l.id, l.name]))),
      listed: (ids, whole) => {
        const there = new Set(ids)
        const moved = !same(scope, this.#scope)
        if (whole || moved) for (const id of this.#box.keys()) if (!there.has(id)) this.#box.delete(id)
        for (const set of [this.#doubt, this.#spoiled]) for (const id of set.keys()) if (!there.has(id)) set.delete(id)
        this.#scope = scope
        this.#filling ||= !this.#box.size && ids.length > 0
        this.#setProblem(null)
        this.#show()
        this.#tell()
        if (moved) this.#feed.sync()
      },
      got: (id, thread, history, beat) => {
        let kept = null
        try {
          kept = keptOf({ ...thread, id }, this.#o.account.status().email ?? '', history)
        } catch {
          // As one that cannot be read.
        }
        cycle.seen.add(id)
        this.#doubt.delete(id)
        if (!kept) {
          this.#box.delete(id)
          this.#spoiled.set(id, history)
          return showNow()
        }
        this.#spoiled.delete(id)
        if (!this.#marks.believes(id, beat)) {
          kept.read = this.#box.get(id)?.read ?? kept.read
          kept.history = ''
          this.#doubt.add(id)
        }
        this.#box.set(id, kept)
        showNow()
      },
      lost: (id) => {
        cycle.seen.add(id)
        this.#doubt.delete(id)
        this.#box.delete(id)
        showNow()
      },
      spoiled: (id, history) => {
        cycle.seen.add(id)
        this.#doubt.delete(id)
        this.#spoiled.set(id, history)
      },
    }
    // An answer that came just before the look was given up is dropped with it: it may be about another account.
    const live = Object.entries(found).map(([name, take]) => [name, (...args) => (signal.aborted ? undefined : take(...args))])
    return { needs, beat: () => this.#marks.beat(), ...Object.fromEntries(live) }
  }

  /** Which mail is meant cannot be said: a list of it that is there stays, one of other mail goes. */
  #without(why, scope) {
    if (!same(scope, this.#scope)) {
      this.#box.clear()
      this.#scope = scope
      this.#filling = this.#capped = false
      this.#show()
      this.#feed.sync()
    }
    this.#cycle = this.#since = null
    this.#setProblem(why)
  }

  /** After a mark nobody knows the end of: Gmail's history has it, if it was taken. Never sooner than a failure lets it. */
  #lookSoon() {
    if (!this.#failed) this.#due = Math.min(this.#due, this.#o.time.steady() + SOON_MS)
    this.#latch.wake()
  }

  /** One call to Gmail for this account, when the pace has room for it. */
  async #ask(name, args, { ceiling, units = UNITS[name], signal, ...options }) {
    const { account } = this.#o
    const owner = this.#owner
    const held = this.#pace.held()
    if (held) throw new GmailError('busy', 'Gmail asks to wait.', { retryMs: held })
    try {
      await this.#pace.room(units, ceiling, signal)
    } catch {
      throw cancelled()
    }
    const here = () => {
      if (!owner || account.owner !== owner || this.#owner !== owner) throw cancelled()
    }
    here()
    try {
      const alone = name === 'thread' || name === 'setUnread'
      const answer = await account.call(name, args, { ...options, ...(signal ? { signal } : {}), alone })
      here()
      return answer
    } catch (e) {
      if (e?.kind === 'busy' && e.retryMs) this.#pace.hold(e.retryMs)
      throw e
    }
  }

  // Keeping

  async #keepOn() {
    const { time } = this.#o
    for (;;) {
      await this.#keepLatch.wait()
      // Many changes are one writing.
      const until = time.steady() + KEEP_AFTER_MS
      while (time.steady() < until) await new Promise((go) => time.after(until - time.steady(), go))
      await this.#keepNow()
    }
  }

  async #keepNow() {
    const owner = this.#owner
    if (!owner || !this.#unkept || !this.#scope) return
    this.#unkept = false
    const still = () => this.#owner === owner && this.#o.account.owner === owner
    const used = new Set([...this.#box.values()].flatMap((k) => k.labels))
    const head = {
      owner,
      list: this.#feed.list,
      scope: this.#scope,
      names: [...this.#names].filter(([id]) => used.has(id)),
      at: this.#at,
    }
    if (!(await this.#keep.save(head, [...this.#box.values()], still)) && still()) this.#unkept = true
  }
}

/** A thread's messages as text, oldest first. When it is too long the first one and the newest stay, and `cut` says so. */
function textsOf(thread) {
  const parts = []
  let short = false
  for (const m of (Array.isArray(thread?.messages) ? thread.messages : []).slice(-200)) {
    try {
      const kept = keptOf({ id: thread.id, messages: [m] }, '')
      if (!kept) continue
      const text = messageText(m) || kept.preview
      if (!text) continue
      short ||= text.length > TEXT.part
      const labels = m.labelIds ?? []
      const mine = labels.includes('SENT') && !labels.includes('INBOX')
      const from = kept.from?.name ?? kept.from?.address
      parts.push({ time: kept.time, ...(from ? { from } : {}), ...(mine ? { mine } : {}), text: cut(text, TEXT.part) })
    } catch {
      // One message nobody can read leaves the others.
    }
  }
  parts.sort((a, b) => (a.time < b.time ? -1 : a.time > b.time ? 1 : 0))
  let size = parts.reduce((n, p) => n + p.text.length, 0)
  for (; size > TEXT.all; short = true) size -= parts.splice(1, 1)[0].text.length
  return { parts, ...(short ? { cut: true } : {}) }
}
