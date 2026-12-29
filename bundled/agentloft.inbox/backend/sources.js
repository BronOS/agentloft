// The sources that are on, each with its list, followed by the rules of docs/plugins/inbox-feed.md.
//
// - Each source has a loop of its own, so one that is slow, gone or lying holds up no other. Its loop only reads the list; events
//   change it in between, and those that come during a read are kept and applied after it.
// - A call that fails is a problem on that source's line, and the last list stays. It is tried again, later each time, and at
//   once when the source says something: that is how one that started again is found.
// - A source is one backend for all projects, so it has one list here, however many projects it is on in. Its events come once
//   for each of them; their numbers tell the copies.
// - No text of a source gets into a log or an error: what a failed call said may hold a mail's words.

import { describeFrom, isId, isObject, itemFrom, LIMITS, line, stateFrom } from './items.js'
import { Latch } from './latch.js'

const FEED_MAJOR = '1'
const CALL_MS = 10_000
/** A mark may wait for a place in the service's quota. */
const MARK_MS = 60_000
/** Without any news the list is read again: an event may have been lost, and a source that died says nothing. */
const AGAIN_MS = 5 * 60_000
/** After a read that failed, doubled each time. */
const RETRY_MS = 1_000
const RETRY_MAX_MS = 60_000
/** Between two reads. A source that asks for one after the other, BUSY of them, waits longer. */
const GAP_MS = 1_000
const BUSY = 10
const BUSY_GAP_MS = 10_000
const PAGES = LIMITS.items / LIMITS.page
/** So many calls for one read: the list may change under it a few times. */
const MOST_CALLS = 4 * PAGES
/** Events kept during a read; for more than these the list is read once more. */
const MOST_HELD = 20
/** How often is looked who is on: nothing says so when a source goes. */
const LOOK_MS = 15_000
export const NEWS = 'Something new came in it.'

const isNumber = (v) => Number.isSafeInteger(v)
const newestFirst = (a, b) => (a.time < b.time ? 1 : a.time > b.time ? -1 : a.id < b.id ? -1 : 1)

class Source {
  /** The projects it is on in. */
  projects = []
  about
  /** How many it sent that are not as the contract says. */
  bad = 0
  /** Its list was read once. */
  known = false
  #o
  #latch = new Latch()
  #stopped = false
  #items = new Map()
  #list = 0
  #state = stateFrom({ state: 'ok' })
  /** Why the last read failed, in words for the person. */
  #trouble = null
  #failed = 0
  #retryMs = 0
  /** Events that came while the list is read: [name, data]. */
  #held = null
  /** The person's last word on an item that is still on its way, by id: { rev, read, end }. */
  #marks = new Map()

  constructor(plugin, o) {
    this.plugin = plugin
    this.about = describeFrom(null, plugin)
    this.#o = o
  }

  /** As the service said it, or why Inbox cannot say. */
  get state() {
    return this.#trouble ? { state: 'error', text: this.#trouble, at: this.#state.at } : this.#state
  }

  /** It is there, and its first list is still to come. */
  get waiting() {
    return !this.known && !this.#trouble
  }

  /** The list is what the service has now: what is not in it is gone. */
  get sure() {
    return this.known && !this.#trouble && this.#state.state === 'ok'
  }

  /** @returns {import('./items.js').Item | undefined} with the person's mark, when one is on its way */
  item(id) {
    const item = this.#items.get(id)
    const mark = this.#marks.get(id)
    return item && mark?.rev === item.rev ? { ...item, read: mark.read } : item
  }

  /** @returns {import('./items.js').Item[]} */
  items() {
    return [...this.#items.keys()].map((id) => this.item(id))
  }

  /** Follows the list for as long as the source is there. */
  async run() {
    for (let inARow = 0; !this.#stopped;) {
      await this.#read()
      if (this.#stopped) return
      this.#o.changed()
      await this.#latch.pause(inARow < BUSY ? GAP_MS : BUSY_GAP_MS)
      const wait = this.#failed ? Math.min(Math.max(this.#retryMs, RETRY_MS * 2 ** (this.#failed - 1)), RETRY_MAX_MS) : AGAIN_MS
      const from = Date.now()
      const asked = await this.#latch.wait(wait)
      inARow = asked && Date.now() - from < BUSY_GAP_MS ? inARow + 1 : 0
    }
  }

  stop() {
    this.#stopped = true
    this.#latch.stop()
  }

  async #read() {
    this.#held = []
    try {
      const about = describeFrom(await this.ask('describe'), this.plugin)
      if (this.#stopped) return
      this.about = about
      // The events of the day are Calendar's, whose plugin and place in the list are still to come.
      const pages = about.gives === 'items' ? await this.#pages() : null
      if (this.#stopped) return
      this.#take(pages)
      this.#trouble = null
      this.#failed = 0
    } catch (e) {
      if (this.#stopped) return
      this.#failed = Math.min(this.#failed + 1, 10)
      this.#retryMs = isNumber(e?.retryMs) ? e.retryMs : 0
      this.#trouble = this.why(e, 'gave no list that can be read.')
      if (e?.reason === 'noProvider') this.#o.gone()
    } finally {
      const held = this.#held
      this.#held = null
      for (const [name, data] of held) this.event(name, data)
    }
  }

  async #pages() {
    let pages = []
    let after
    for (let calls = 0; calls < MOST_CALLS; calls++) {
      const page = await this.ask('snapshot', after === undefined ? {} : { after })
      if (!isObject(page) || !isNumber(page.list) || !Array.isArray(page.items)) throw new Error('no page')
      // Another number: the list changed, and this is the first page of the new one.
      if (pages.length && page.list !== pages[0].list) pages = []
      pages.push(page)
      after = page.next
      if (typeof after !== 'string' || !after || after.length > LIMITS.after || pages.length === PAGES) return pages
    }
    throw new Error('the list never stays')
  }

  #take(pages) {
    this.known = true
    this.#items.clear()
    this.bad = 0
    if (!pages) return
    this.#list = pages[0].list
    this.#state = stateFrom(pages.at(-1).state)
    for (const { items } of pages) {
      this.bad += Math.max(0, items.length - LIMITS.page)
      for (const v of items.slice(0, LIMITS.page)) {
        const item = itemFrom(v)
        if (!item || this.#items.has(item.id)) this.bad++
        else this.#items.set(item.id, item)
      }
    }
  }

  event(name, data) {
    if (!isObject(data)) return
    if (name === 'sync') {
      // What it says of itself counts at once: that it is signed out, above all.
      if (this.known) this.#state = stateFrom(data.state)
      this.#latch.wake()
      return this.#o.changed()
    }
    if (name !== 'items' && name !== 'gone') return
    if (this.#held) return void (this.#held.length < MOST_HELD ? this.#held.push([name, data]) : this.#latch.wake())
    const { was, list } = data
    const changed = name === 'items' ? data.items : data.ids
    if (!this.known || (isNumber(list) && list <= this.#list)) return
    // Something in between is missing, or it is not as the contract says: the list itself will tell.
    if (!isNumber(list) || !isNumber(was) || was > this.#list || !Array.isArray(changed) || changed.length > LIMITS.changed) return this.#latch.wake()
    this.#list = list
    for (const v of changed) {
      const id = name === 'items' ? v?.id : v
      const item = name === 'items' ? itemFrom(v) : null
      if (item) this.#items.set(id, item)
      else this.#items.delete(id)
      if (name === 'items' && !item) this.bad++
    }
    if (this.#items.size > LIMITS.items) {
      this.#items = new Map([...this.#items.values()].sort(newestFirst).slice(0, LIMITS.items).map((i) => [i.id, i]))
    }
    this.#o.changed()
  }

  /**
   * Marks an item at the source, and shows it at once. Answers `null`, or why it was not done, in words for the person: then the
   * item is shown as the source has it.
   *
   * An item has one call on its way at most. What the person says meanwhile takes the place of what was said before, and goes when
   * that call is over: so the last word is the last one at the source too, however long the first was told to wait.
   */
  async mark({ id, rev }, read) {
    const running = this.#marks.has(id)
    this.#marks.set(id, { rev, read, end: Date.now() + MARK_MS })
    this.#o.changed()
    if (running) return null
    let why
    let word
    do {
      word = this.#marks.get(id)
      const item = this.#items.get(id)
      if (item && item.rev !== word.rev) why = NEWS
      else {
        try {
          why = await this.#send(id, item, word)
        } catch (e) {
          // Nothing was done, and the source says when to come back.
          if (e?.code === 'limited' && isNumber(e.retryMs) && Date.now() + e.retryMs < word.end) {
            await new Promise((go) => setTimeout(go, Math.max(e.retryMs, 100)))
            word = null
          } else why = this.why(e, 'did not do it.')
        }
      }
    } while (this.#marks.get(id) !== word)
    this.#marks.delete(id)
    // Time may have run out for the call and not for the mark.
    if (why) this.#latch.wake()
    this.#o.changed()
    return why
  }

  async #send(id, item, { read, end }) {
    const said = await this.ask('setRead', { ids: [id], read }, { timeoutMs: Math.max(1, end - Date.now()) })
    if (Array.isArray(said?.done) && said.done.includes(id)) {
      // Its event may still be on the way. An item that is another object by now was told of since, and that is newer than this
      // answer.
      if (item && this.#items.get(id) === item) this.#items.set(id, { ...item, read })
      return null
    }
    const refused = Array.isArray(said?.refused) ? said.refused.find((r) => r?.id === id) : null
    return line(refused?.text, 200) || `${this.about.name} did not do it.`
  }

  /** One call, in `project` or in any where the source is on. */
  ask(method, args = {}, options = {}, project = this.projects[0]) {
    return this.#o.call(project, this.plugin, method, args, { timeoutMs: CALL_MS, ...options })
  }

  /** Why a call failed, in Inbox's own words for the person: `other` for what has none here. */
  why(e, other) {
    const words = { timeout: 'does not answer.', unavailable: 'is not running.', limited: 'asks to wait.' }
    return `${this.about.name} ${e?.reason === 'noProvider' ? 'is off here.' : (words[e?.code] ?? other)}`
  }
}

export class Sources {
  #o
  #latch = new Latch()
  /** By project: the plugins that give a feed there, as was last said, or `null` before that. */
  #on = new Map()
  #all = new Map()
  #stopped = false
  /** It knows who is on: the last look failed nowhere. */
  sure = false

  /**
   * @param {{ collect: (project: string) => Promise<{ plugin: string, version: string }[]>,
   *   call: (project: string, plugin: string, method: string, args: object, options: object) => Promise<unknown>,
   *   changed: () => void }} o `changed`: a list, a state or who is on may be another. Every call ends by its `timeoutMs`.
   */
  constructor(o) {
    this.#o = o
  }

  /** Where Inbox is on. */
  projects(ids) {
    for (const id of this.#on.keys()) if (!ids.includes(id)) this.#on.delete(id)
    for (const id of ids) if (!this.#on.has(id)) this.#on.set(id, null)
    this.look()
  }

  /** Looks who is on, soon. */
  look() {
    this.#latch.wake()
  }

  get(plugin) {
    return this.#all.get(plugin)
  }

  /** Whether it was ever said who is on in a project. */
  knows(project) {
    return Boolean(this.#on.get(project))
  }

  /** The sources of a project that have items. @returns {Source[]} */
  in(project) {
    return this.all().filter((s) => s.projects.includes(project) && s.about.gives === 'items')
  }

  all() {
    return [...this.#all.values()].sort((a, b) => (a.plugin < b.plugin ? -1 : 1))
  }

  /** An event of a source that is on in `project`, as agentloft says. */
  event(plugin, project, name, data) {
    const source = this.#all.get(plugin)
    if (!source?.projects.includes(project)) this.look()
    source?.event(name, data)
  }

  async run() {
    while (!this.#stopped) {
      await this.#latch.wait(LOOK_MS)
      let failed = false
      await Promise.all([...this.#on.keys()].map(async (project) => {
        try {
          const there = await this.#o.collect(project)
          const plugins = there.filter((p) => isId(p.plugin) && p.version.split('.')[0] === FEED_MAJOR).map((p) => p.plugin)
          if (this.#on.has(project)) this.#on.set(project, plugins)
        } catch {
          // Who was on there stays.
          failed = true
        }
      }))
      if (this.#stopped) return
      this.sure = !failed
      this.#settle()
    }
  }

  stop() {
    this.#stopped = true
    this.#latch.stop()
    for (const s of this.#all.values()) s.stop()
  }

  #settle() {
    const was = JSON.stringify(this.all().map((s) => [s.plugin, s.projects]))
    const on = new Set([...this.#on.values()].flatMap((plugins) => plugins ?? []))
    for (const [plugin, source] of this.#all) {
      if (on.has(plugin)) continue
      source.stop()
      this.#all.delete(plugin)
    }
    for (const plugin of on) {
      const source = this.#all.get(plugin) ?? new Source(plugin, { call: this.#o.call, changed: this.#o.changed, gone: () => this.look() })
      source.projects = [...this.#on].filter(([, plugins]) => plugins?.includes(plugin)).map(([project]) => project)
      if (this.#all.has(plugin)) continue
      this.#all.set(plugin, source)
      void source.run()
    }
    if (JSON.stringify(this.all().map((s) => [s.plugin, s.projects])) !== was) this.#o.changed()
  }
}
