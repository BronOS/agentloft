// A mailbox that answers as the Gmail API's reference says, for the calls the plugin makes. It is held in memory, and a test changes
// it while it is read. Everything in it is made up.
//
// https://developers.google.com/workspace/gmail/api/reference/rest/v1 has each method; what each one here rests on is beside it.
// Two things are not in the reference, and are so in answers the cc-cockpit plugin has read for months: a list has the newest
// thread first, and `format=metadata` gives a message's `snippet` too.

const ME = '/gmail/v1/users/me/'
/** https://developers.google.com/workspace/gmail/api/reference/quota */
const UNITS = { profile: 1, labels: 1, history: 2, threads: 10, thread: 40, whole: 120, modify: 10, attachment: 20 }
const DAY = 86_400_000

export const json = (status, body, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })
/** https://developers.google.com/workspace/gmail/api/guides/handle-errors */
export const no = (status, reason, headers) =>
  json(status, { error: { code: status, message: 'Made up.', errors: [{ domain: 'global', reason, message: 'Made up.' }] } }, headers)

export class Mailbox {
  /** Whose it is: no address in the code, for V8 keeps code in files of its own, where the tests look for private text. */
  email = ''
  /** What `newer_than` counts from. */
  now = () => Date.now()
  /** At most this many threads a page, where the call asks for more: Google may give fewer than asked. */
  pageSize = 500
  /** Every call: { name, units, … }. */
  asked = []
  /**
   * Units in any minute, by `now`, after which it is 403 `userRateLimitExceeded`: Google has 6,000. What is refused counts too
   * (https://developers.google.com/workspace/gmail/api/reference/quota). None by default.
   */
  quota = Infinity
  /** The bytes of parts that a message only names, in base64url, by `attachmentId`. */
  attachments = {}
  #threads = new Map()
  #labels = []
  /** { id, threads }: which threads changed at a history id. */
  #history = []
  #at = 1000
  /** History ids below this are forgotten. */
  #oldest = 1000
  /** The last minute's calls: { at, units }. */
  #spent = []

  /** Adds a thread, or puts another in its place: as `threads.get` answers it, without the history ids. */
  put(...threads) {
    for (const t of threads) this.#change(t.id, structuredClone(t))
    return this
  }

  remove(id) {
    this.#change(id, null)
  }

  /** The person's own labels: { id, name }. */
  label(...labels) {
    this.#labels = labels
    return this
  }

  thread(id) {
    return this.#threads.get(id)
  }

  /** Marks at Gmail, as the person does elsewhere. */
  mark(id, unread) {
    const t = this.#threads.get(id)
    const labels = (m) => [...(m.labelIds ?? []).filter((l) => l !== 'UNREAD'), ...(unread ? ['UNREAD'] : [])]
    this.#change(id, { ...t, messages: t.messages.map((m) => ({ ...m, labelIds: labels(m) })) })
  }

  /** The history so far can no longer be asked for: 404, as after a week. */
  forgetHistory() {
    this.#at += 7
    this.#oldest = this.#at
    this.#history = []
  }

  /** The mailbox as it is now, which later changes do not touch: for an answer that is behind. */
  copy() {
    const old = new Mailbox()
    Object.assign(old, { email: this.email, now: this.now, pageSize: this.pageSize, attachments: this.attachments })
    old.#threads = new Map(this.#threads)
    old.#labels = this.#labels
    old.#history = [...this.#history]
    old.#at = this.#at
    old.#oldest = this.#oldest
    return old
  }

  #change(id, thread) {
    // "History IDs increase chronologically but are not contiguous."
    this.#at += 3
    this.#history.push({ id: String(this.#at), thread: id })
    if (thread) this.#threads.set(id, { ...thread, historyId: String(this.#at) })
    else this.#threads.delete(id)
  }

  /** @param {string} url @param {{ method: string, body?: string }} init @returns {Response} */
  answer(url, { method, body }) {
    const u = new URL(url)
    const path = u.pathname.replace(ME, '')
    const q = u.searchParams
    const [, id, modify] = /^threads\/([^/]+)(\/modify)?$/.exec(path) ?? []
    // users.messages.attachments/get
    const [, message, part] = /^messages\/([^/]+)\/attachments\/([^/]+)$/.exec(path) ?? []
    const name = modify ? 'modify' : part ? 'attachment' : id ? (q.get('format') === 'metadata' ? 'thread' : 'whole') : path
    const units = UNITS[name]
    if (units === undefined || method !== (modify ? 'POST' : 'GET')) return no(404, 'notFound')
    this.asked.push({ name, units, ...(id ? { id } : {}), ...(q.size ? { q: q.toString() } : {}) })
    const at = this.now()
    this.#spent = this.#spent.filter((s) => at - s.at < 60_000)
    this.#spent.push({ at, units })
    if (this.#spent.reduce((n, s) => n + s.units, 0) > this.quota) return no(403, 'userRateLimitExceeded')
    if (modify) return this.#modify(id, JSON.parse(body))
    if (id) return this.#get(id, q)
    if (part) {
      const there = [...this.#threads.values()].some((t) => t.messages.some((m) => m.id === message))
      const data = there ? this.attachments[part] : undefined
      return data === undefined ? no(404, 'notFound') : json(200, { size: atob(data.replaceAll('-', '+').replaceAll('_', '/')).length, data })
    }
    if (path === 'profile') return json(200, { emailAddress: this.email, messagesTotal: 9, threadsTotal: this.#threads.size, historyId: String(this.#at) })
    if (path === 'labels') return json(200, { labels: [{ id: 'INBOX', name: 'INBOX', type: 'system' }, ...this.#labels.map((l) => ({ ...l, type: 'user' }))] })
    return path === 'history' ? this.#since(q) : this.#list(q)
  }

  // users.history/list: records after `startHistoryId`, a page of `maxResults`; 404 when it is out of date.
  #since(q) {
    const start = Number(q.get('startHistoryId'))
    if (!(start >= this.#oldest) || start > this.#at) return no(404, 'notFound')
    const after = this.#history.filter((h) => Number(h.id) > start)
    const max = Math.min(Number(q.get('maxResults') ?? 100), 500)
    const history = after.slice(0, max).map((h) => ({ id: h.id, messages: [{ id: h.thread, threadId: h.thread }] }))
    // With no change there is no `history` at all.
    return json(200, { ...(history.length ? { history } : {}), ...(after.length > max ? { nextPageToken: 'h2' } : {}), historyId: String(this.#at) })
  }

  // users.threads/list: threads with a message that has all of `labelIds` and that `q` finds. Spam and Trash are left out.
  #list(q) {
    const labels = q.getAll('labelIds')
    const words = (q.get('q') ?? '').split(' ').filter(Boolean)
    const has = (m, l) => (m.labelIds ?? []).includes(l)
    const tests = words.map((w) => {
      const days = /^newer_than:(\d+)d$/.exec(w)?.[1]
      if (days) return (m) => Number(m.internalDate) > this.now() - Number(days) * DAY
      // The Primary tab: what is in none of the others.
      if (w === 'category:primary') return (m) => !(m.labelIds ?? []).some((l) => /^CATEGORY_(?!PERSONAL)/.test(l))
      if (w === 'is:unread') return (m) => has(m, 'UNREAD')
      throw new Error(`the stand-in does not know ${w}`)
    })
    const found = (m) => !has(m, 'SPAM') && !has(m, 'TRASH') && labels.every((l) => has(m, l)) && tests.every((t) => t(m))
    const newest = (t) => Math.max(...t.messages.map((m) => Number(m.internalDate) || 0))
    const all = [...this.#threads.values()].filter((t) => t.messages.some(found)).sort((a, b) => newest(b) - newest(a))
    const from = q.has('pageToken') ? Number(/^p(\d+)$/.exec(q.get('pageToken') ?? '')?.[1]) : 0
    if (Number.isNaN(from)) return no(400, 'badRequest')
    const end = from + Math.min(Number(q.get('maxResults') ?? 100), 500, this.pageSize)
    const threads = all.slice(from, end).map((t) => ({ id: t.id, snippet: t.messages.at(-1).snippet ?? '', historyId: t.historyId }))
    return json(200, { ...(threads.length ? { threads } : {}), ...(end < all.length ? { nextPageToken: `p${end}` } : {}), resultSizeEstimate: all.length })
  }

  // users.threads/get: `metadata` has the headers asked for and no bodies, `full` has all.
  #get(id, q) {
    const t = this.#threads.get(id)
    if (!t) return no(404, 'notFound')
    if (q.get('format') !== 'metadata') return json(200, t)
    const names = q.getAll('metadataHeaders').map((n) => n.toLowerCase())
    const headers = (m) => (m.payload?.headers ?? []).filter((h) => names.includes(h?.name?.toLowerCase()))
    return json(200, { ...t, messages: t.messages.map((m) => ({ ...m, payload: { mimeType: m.payload?.mimeType, headers: headers(m) } })) })
  }

  // users.threads/modify: "applies to all messages in the thread". Google says that a Thread comes back, not what is in it.
  #modify(id, { addLabelIds = [] }) {
    if (!this.#threads.has(id)) return no(404, 'notFound')
    this.mark(id, addLabelIds.includes('UNREAD'))
    return json(200, { id, messages: this.#threads.get(id).messages.map((m) => ({ id: m.id, threadId: id, labelIds: m.labelIds })) })
  }
}
