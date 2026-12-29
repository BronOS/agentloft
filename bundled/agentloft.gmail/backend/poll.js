// One look at Gmail: whether anything changed, and if so the whole list, and the threads that are new or others now. It keeps
// nothing itself: `box` is what the caller has, and hears of each thread as it comes.
//
// - The history first (https://developers.google.com/workspace/gmail/api/guides/sync): with nothing new since the last look, that
//   one call is all. A 404 means that Gmail no longer has the history from there: then everything is looked at.
// - Then the list of threads, whose `historyId` tells the ones that changed. Gmail gives it in pages, and a mail that comes
//   between two of them moves the others: so the history is asked again after, and a list that changed under way is taken anew.
//   Nothing counts as gone by a list that may have a hole.
// - A thread costs 40 of the 6,000 units a person has a minute, so the first look at a full inbox takes minutes. It goes in
//   rounds of ROUND threads: each starts with the list again, so mail that comes meanwhile is not left to the end. Unread mail
//   comes first, then the newest, and last what could not be read before.
// - One thread that Gmail does not give costs itself. Only IN_A_ROW of them, with no answer in between, are a fault of the whole.

import { GmailError, ofOne } from './http.js'
import { isId } from './model.js'

/** Items of one source, as the feed has it. */
export const MOST = 1_000
const ROUND = 100
const AT_ONCE = 4
/** One more than are asked at once: so many in a row are no accident. */
const IN_A_ROW = 5
/** From so many threads on, the unread ones are asked for first. */
const MANY = 25
/** Google may give fewer threads a page than asked for. */
const PAGES = 30
/** How often a list that changed under way is taken anew before it is used as it is. */
const ANEW = 3

const changedIn = (h) => (Array.isArray(h?.history) && h.history.length > 0) || Boolean(h?.nextPageToken)
const historyOf = (v) => (/^[0-9]{1,30}$/.test(String(v?.historyId)) ? String(v.historyId) : null)

/** What `labels` and `q` ask for: Inbox, its Primary tab, or a label by its id; `null` when there is no such label. */
export function searchOf(scope, labels) {
  // Google counts the days, so a wrong clock here loses no mail: https://support.google.com/mail/answer/7190
  const q = `newer_than:${scope.days}d`
  if (scope.from === 'inbox') return { labels: ['INBOX'], q }
  if (scope.from === 'primary') return { labels: ['INBOX'], q: `category:primary ${q}` }
  const id = labelNamed(scope.label, labels)
  return id ? { labels: [id], q } : null
}

const sameName = (name) => name.normalize('NFC').toLowerCase().replace(/\s+/g, ' ').trim()

/** A label the person made, by its name: as it is written, or else in any case. */
function labelNamed(name, labels) {
  const own = labels.filter((l) => l.own)
  return (own.find((l) => l.name === name) ?? own.find((l) => sameName(l.name) === sameName(name)))?.id
}

/** An answer that is none must not pass for an empty list: all that is here would go. */
const bad = () => new GmailError('bad', 'Gmail’s answer is no list.')

/** `labels.list`'s answer, without what is no label. Gmail's own are always in it. */
const labelsOf = (answer) => {
  if (!Array.isArray(answer?.labels)) throw bad()
  return answer.labels
    .filter((l) => typeof l?.id === 'string' && l.id.length <= 200 && typeof l.name === 'string')
    .map(({ id, name, type }) => ({ id, name, own: type === 'user' }))
}

/**
 * @param {{
 *   ask: (name: string, args?: object) => Promise<any>,
 *   scope: { from: string, label: string, days: number },
 *   since: string | null, force: boolean,
 *   box: { needs(id: string, history: string): boolean, tries(id: string): number, labels(all: object[]): void,
 *     listed(threads: Map<string, string>, whole: boolean): void, beat(): number,
 *     got(id: string, thread: any, history: string, beat: number): void, lost(id: string, history: string): void,
 *     failed(id: string, history: string): void },
 * }} o `since`: where the last look ended; `force` looks at everything
 * @returns {Promise<{ since: string | null, looked: 'history' | 'list' | 'noLabel', news?: boolean, whole?: boolean, more?: boolean, capped?: boolean }>}
 *   `news`: something may have changed since the last look; `whole`: the list had no hole; `more`: some threads are still to be read
 */
export async function poll({ ask, scope, since, force, box }) {
  let now = null
  if (since && !force) {
    const h = await historySince(since)
    // From the same place again the next time: a change that Gmail's history had not yet is not stepped over.
    if (h && !changedIn(h)) return { since, looked: 'history' }
    now = historyOf(h)
  }
  // Before the list, so that what changes from here on shows at the next look.
  now ??= historyOf(await ask('profile'))
  const labels = labelsOf(await ask('labels'))
  const search = searchOf(scope, labels)
  if (!search) return { since: null, looked: 'noLabel' }
  box.labels(labels)

  let list
  for (let n = 1; ; n++) {
    list = await everyPage(search)
    if (list.pages === 1 || !now) break
    const h = await historySince(now)
    if (h && !changedIn(h)) break
    if (n === ANEW) {
      list.whole = false
      break
    }
    now = historyOf(h) ?? historyOf(await ask('profile'))
  }
  box.listed(list.threads, list.whole)

  const stale = [...list.threads].filter(([id, history]) => box.needs(id, history))
  if (stale.length > MANY) {
    const { threads: unread } = await everyPage({ ...search, q: `${search.q} is:unread` })
    stale.sort(([a], [b]) => unread.has(b) - unread.has(a))
  }
  stale.sort(([a], [b]) => box.tries(a) - box.tries(b))
  const onward = await readAll(stale.slice(0, ROUND))
  return { since: now, looked: 'list', news: now !== since, whole: list.whole, more: onward && stale.length > ROUND, capped: list.capped }

  /** What changed since a history id, or `null` when Gmail no longer knows. */
  async function historySince(start) {
    try {
      return (await ask('history', { start })) ?? {}
    } catch (e) {
      if (e?.kind !== 'notFound') throw e
      return null
    }
  }

  async function everyPage(search) {
    const threads = new Map()
    let page
    let pages = 0
    let over = false
    do {
      const answer = await ask('threads', { ...search, page })
      // Of an empty list Gmail leaves `threads` out.
      if (typeof answer !== 'object' || answer === null || !Array.isArray(answer.threads ?? [])) throw bad()
      for (const t of answer.threads ?? []) {
        if (!isId(t?.id) || threads.has(t.id)) continue
        if (threads.size < MOST) threads.set(t.id, historyOf(t) ?? '')
        else over = true
      }
      page = typeof answer?.nextPageToken === 'string' && answer.nextPageToken ? answer.nextPageToken : undefined
      pages++
    } while (page && threads.size < MOST && pages < PAGES)
    // The newest 1,000 are the whole list too: what is older is not taken.
    const full = threads.size === MOST
    return { threads, pages, capped: over || (full && Boolean(page)), whole: full || !page }
  }

  /**
   * What fails for one thread is told to the box; what is about all of them ends the look, and what was read is kept. Answers
   * whether there is a point in going on with more.
   */
  async function readAll(threads) {
    let stop = null
    let row = 0
    let fresh = false
    const next = threads.values()
    const one = async () => {
      for (const [id, history] of next) {
        if (stop) return
        const beat = box.beat()
        const known = box.tries(id) > 0
        try {
          box.got(id, await ask('thread', { thread: id }), history, beat)
          row = 0
          fresh = false
        } catch (e) {
          if (e?.kind === 'notFound') {
            box.lost(id, history)
            row = 0
          } else if (!ofOne(e)) stop ??= e
          else {
            box.failed(id, history)
            fresh ||= !known
            // Of threads that failed before it says nothing new: the others wait for their next turn.
            if (++row >= IN_A_ROW) stop ??= fresh ? e : 'later'
          }
        }
      }
    }
    await Promise.all(Array.from({ length: AT_ONCE }, one))
    if (stop && stop !== 'later') throw stop
    return !stop
  }
}
