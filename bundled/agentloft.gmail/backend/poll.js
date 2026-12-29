// One look at Gmail: whether anything changed, and if so the whole list, and the threads that are new or others now. It keeps
// nothing itself: `box` is what the caller has, and hears of each thread as it comes.
//
// - The history first (https://developers.google.com/workspace/gmail/api/guides/sync): with nothing new since the last look, that
//   one call is all. A 404 means that Gmail no longer has the history from there: then everything is looked at.
// - Then the list of threads, whose `historyId` tells the ones that changed. Gmail gives it in pages, and a mail that comes
//   between two of them moves the others: so the history is asked again after, and a list that changed under way is taken anew.
//   Nothing counts as gone by a list that may have a hole.
// - A thread costs 40 of the 6,000 units a person has a minute, so the first look at a full inbox takes minutes. It goes in
//   rounds of ROUND threads: each starts with the list again, so mail that comes meanwhile is not left to the end.

import { isId } from './model.js'

/** Items of one source, as the feed has it. */
export const MOST = 1_000
const ROUND = 100
const AT_ONCE = 4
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

/** `labels.list`'s answer, without what is no label. */
const labelsOf = (answer) =>
  (Array.isArray(answer?.labels) ? answer.labels : [])
    .filter((l) => typeof l?.id === 'string' && l.id.length <= 200 && typeof l.name === 'string')
    .map(({ id, name, type }) => ({ id, name, own: type === 'user' }))

/**
 * @param {{
 *   ask: (name: string, args?: object) => Promise<any>,
 *   scope: { from: string, label: string, days: number },
 *   since: string | null, force: boolean,
 *   box: { needs(id: string, history: string): boolean, labels(all: object[]): void, listed(ids: string[], whole: boolean): void,
 *     beat(): number, got(id: string, thread: any, history: string, beat: number): void, lost(id: string): void,
 *     spoiled(id: string, history: string): void },
 * }} o `since`: where the last look ended; `force` looks at everything
 * @returns {Promise<{ since: string | null, looked: 'history' | 'list' | 'noLabel', whole?: boolean, more?: boolean, capped?: boolean }>}
 *   `whole`: the list had no hole; `more`: some threads are still to be read
 */
export async function poll({ ask, scope, since, force, box }) {
  let now = null
  if (since && !force) {
    const h = await historySince(since)
    if (h && !changedIn(h)) return { since: historyOf(h) ?? since, looked: 'history' }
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
  box.listed([...list.threads.keys()], list.whole)

  const stale = [...list.threads].filter(([id, history]) => box.needs(id, history))
  await readAll(stale.slice(0, ROUND))
  return { since: now, looked: 'list', whole: list.whole, more: stale.length > ROUND, capped: list.capped }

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
      for (const t of Array.isArray(answer?.threads) ? answer.threads : []) {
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

  /** One thread that is gone or cannot be read costs itself; anything else ends the look, and what was read is kept. */
  async function readAll(threads) {
    let failed = null
    const next = threads.values()
    const one = async () => {
      for (const [id, history] of next) {
        if (failed) return
        const beat = box.beat()
        try {
          box.got(id, await ask('thread', { thread: id }), history, beat)
        } catch (e) {
          if (e?.kind === 'notFound') box.lost(id)
          else if (e?.kind === 'bad') box.spoiled(id, history)
          else failed ??= e
        }
      }
    }
    await Promise.all(Array.from({ length: AT_ONCE }, one))
    if (failed) throw failed
  }
}
