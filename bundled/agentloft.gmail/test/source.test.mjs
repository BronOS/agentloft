// The feed from end to end (world.mjs): what Inbox gets, when Gmail is asked, and that no change is lost or made up, whatever
// comes in between.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { itemFrom, LIMITS } from '../../../testkit/inbox-feed/reader.js'
import { json, Mailbox, no } from '../../../testkit/google/mailbox.js'
import { DAY, gate, message, MINUTE, START, Store, thread, unread, world } from './world.mjs'

const limit = { timeout: 60_000 }
const box = (...threads) => new Mailbox().put(...threads)
const three = () => box(thread('a', { ago: 10, labels: unread }), thread('b', { ago: 20 }), thread('c', { ago: 30 }))
const ids = (w) => [...w.reader.items.keys()]
/** What a reader has is what the plugin has, and nothing sent broke a rule of the contract. */
function agrees(w) {
  const now = []
  for (let after; ; ) {
    const page = w.source.snapshot(after ? { after } : {})
    now.push(...page.items)
    if (!(after = page.next)) break
  }
  for (const reader of Object.values(w.readers)) {
    assert.deepEqual(
      [...reader.items.values()].sort((a, b) => (a.id < b.id ? -1 : 1)),
      now.sort((a, b) => (a.id < b.id ? -1 : 1)),
    )
    assert.deepEqual([reader.broken, reader.bad], [[], 0])
  }
}
const state = (w) => w.source.snapshot({}).state

test('the first list: what an item says, and one sync', limit, async () => {
  const w = world({ mailbox: box(thread('a', { labels: [...unread, 'IMPORTANT', 'Label_7'], subject: 'The deploy', text: 'Can you look &amp; tell?' }), thread('b', { ago: 90 }), thread('old', { ago: 8 * 24 * 60 })).label({ id: 'Label_7', name: 'Work/Clients' }) })
  await w.begin()
  assert.deepEqual(ids(w), ['a', 'b'])
  assert.deepEqual(w.item('a'), {
    id: 'a',
    rev: 'a',
    title: 'The deploy',
    time: new Date(START - 60 * MINUTE).toISOString(),
    read: false,
    preview: 'Can you look & tell?',
    from: { name: 'Mira', address: 'mira@harbor.example' },
    to: 'direct',
    place: 'Inbox',
    labels: ['Important', 'Work/Clients'],
  })
  assert.deepEqual(state(w), { state: 'ok', text: '', at: new Date(START).toISOString() })
  assert.deepEqual(w.source.describe(), { name: 'Gmail', scope: 'Inbox, last 7 days', gives: 'items', can: ['setRead', 'content', 'signIn'] })
  agrees(w)
})

test('nothing new is one call; a new mail reads that thread alone and sends that item alone', limit, async () => {
  const w = world({ mailbox: three() })
  await w.begin()
  await w.pass(MINUTE * 1.9)
  const before = w.asked.length
  const told = w.events.length
  await w.pass(MINUTE * 0.2)
  assert.deepEqual(w.names().slice(before), ['history'])
  assert.equal(w.events.length, told, 'the time of the look is no news')

  w.mailbox.put(thread('d', { ago: 0 }))
  const at = w.asked.length
  await w.pass(MINUTE * 2)
  assert.deepEqual(w.names().slice(at), ['history', 'labels', 'threads', 'thread'])
  assert.deepEqual(w.events.slice(told).map((e) => [e.event, e.data.items?.map((i) => i.id)]), [['items', ['d']]])
  agrees(w)

  w.mailbox.remove('b')
  await w.pass(MINUTE * 2)
  assert.deepEqual([w.events.at(-1).event, w.events.at(-1).data.ids], ['gone', ['b']])
  agrees(w)
})

test('every tenth look takes the whole list: a mail leaves it by its age, with no change at Gmail', limit, async () => {
  const w = world({ mailbox: box(thread('a'), thread('b', { ago: 7 * 24 * 60 - 5 })) })
  await w.begin()
  await w.pass(MINUTE * 17)
  assert.deepEqual([w.count('threads'), ids(w)], [1, ['a', 'b']])
  await w.pass(MINUTE * 5)
  assert.deepEqual([w.count('threads'), ids(w)], [2, ['a']])
  agrees(w)
})

test('a history Gmail no longer has: the whole list, and only what differs is read and told', limit, async () => {
  const w = world({ mailbox: three() })
  await w.begin()
  w.mailbox.put(thread('d', { ago: 1 }))
  w.mailbox.remove('c')
  w.mailbox.forgetHistory()
  const at = w.asked.length
  await w.pass(MINUTE * 2)
  assert.deepEqual(w.names().slice(at), ['history', 'profile', 'labels', 'threads', 'thread'])
  assert.deepEqual(ids(w).sort(), ['a', 'b', 'd'])
  // And the next look goes by the history again.
  const then = w.asked.length
  await w.pass(MINUTE * 2)
  assert.deepEqual(w.names().slice(then), ['history'])
  agrees(w)
})

test('1,000 items: read within Google’s quota, then paged, each once', limit, async () => {
  const mailbox = box(...Array.from({ length: 1_100 }, (_, n) => thread(`t${n}`, { ago: n + 1 })))
  mailbox.pageSize = 300
  const w = world({ mailbox })
  await w.begin()
  assert.equal(state(w).text, 'Reading your mail for the first time.')
  await w.pass(MINUTE * 15)
  const units = mailbox.asked.map((a, n) => ({ at: w.asked[n].at, units: a.units }))
  for (const { at } of units) assert.ok(units.filter((u) => u.at >= at && u.at < at + MINUTE).reduce((n, u) => n + u.units, 0) <= 6_000)
  assert.equal(new Set(w.asked.filter((a) => a.name === 'thread').map((a) => a.id)).size, w.count('thread'), 'each thread is read once')

  const pages = []
  for (let after; ; ) {
    const page = w.source.snapshot(after ? { after } : {})
    pages.push(page)
    if (!(after = page.next)) break
  }
  assert.deepEqual(pages.map((p) => [p.items.length, p.total, p.list === pages[0].list]), Array(5).fill([200, 1_000, true]))
  assert.deepEqual(pages.flatMap((p) => p.items.map((i) => i.id)), Array.from({ length: 1_000 }, (_, n) => `t${n}`), 'the newest first')
  assert.equal(state(w).text, 'Only the newest 1,000 are here.')
  agrees(w)

  // A page of a list that is another by now is the first one of the new list.
  mailbox.mark('t500', true)
  await w.pass(MINUTE * 3)
  const anew = w.source.snapshot({ after: pages[1].next })
  assert.deepEqual([anew.items[0].id, anew.next.endsWith('.200'), anew.list > pages[0].list], ['t0', true, true])
  agrees(w)
  // More than a hundred changes at once are one sync.
  const told = w.events.length
  for (let n = 0; n < 150; n++) mailbox.mark(`t${n}`, true)
  await w.pass(MINUTE * 6)
  assert.ok(w.events.slice(told).every((e) => e.event === 'sync' || e.data.items.length <= 100))
  assert.equal([...w.reader.items.values()].filter((i) => i.read === false).length, 151)
  agrees(w)
})

test('a list that changes between two of Gmail’s pages is taken anew; one that never stands still removes nothing', limit, async () => {
  const mailbox = box(...Array.from({ length: 6 }, (_, n) => thread(`t${n}`, { ago: n + 10 })))
  const w = world({ mailbox })
  await w.begin()
  mailbox.pageSize = 3
  // The newest goes while the second page is asked for: t3 moves to the first page, which was read.
  let once = true
  w.before = async ({ name, page }) => {
    if (name === 'threads' && page && once) (once = false), mailbox.remove('t0')
  }
  mailbox.put(thread('new', { ago: 1 }))
  await w.pass(MINUTE * 2)
  assert.deepEqual(ids(w).sort(), ['new', 't1', 't2', 't3', 't4', 't5'])
  agrees(w)

  let n = 0
  w.before = async ({ name, page }) => {
    if (name === 'threads' && page) mailbox.put(thread(`more${n}`, { ago: 0 })), mailbox.remove(`more${n++ - 1}`)
  }
  mailbox.mark('t5', true)
  await w.pass(MINUTE * 2)
  assert.ok(['t1', 't2', 't3', 't4', 't5'].every((id) => w.item(id)))
  w.before = async () => {}
  await w.pass(MINUTE * 2)
  assert.deepEqual(ids(w).filter((id) => id.startsWith('more')).length, 1)
  agrees(w)
})

test('a mark shows at once, goes to Gmail, and the feed is told', limit, async () => {
  const w = world({ mailbox: three() })
  await w.begin()
  const held = gate()
  w.before = ({ name }) => (name === 'modify' ? held : undefined)
  const answer = w.source.setRead({ ids: ['a', 'nobody', 'a'], read: true })
  await w.settle()
  assert.equal(w.item('a').read, true)
  held.open()
  assert.deepEqual(await answer, { done: ['a'], refused: [{ id: 'nobody', reason: 'notFound', text: 'It is no longer in Gmail.' }] })
  assert.deepEqual([w.count('modify'), w.mailbox.thread('a').messages[0].labelIds], [1, ['INBOX']])
  const told = w.events.length
  await w.pass(MINUTE * 2)
  assert.equal(w.events.length, told, 'the look after it says nothing new')
  agrees(w)
})

test('a look that runs while a mark is under way: an older answer never undoes the mark', limit, async () => {
  const w = world({ mailbox: three() })
  await w.begin()
  // The thread changed, so the look reads it; its answer is from before the mark and comes after it.
  w.mailbox.put({ id: 'a', messages: [message('a', { ago: 10, labels: unread }), message('a2', { ago: 1, labels: unread })] })
  const slow = gate()
  w.after = ({ name }) => (name === 'thread' ? slow : undefined)
  await w.pass(MINUTE * 2)
  assert.deepEqual((await w.source.setRead({ ids: ['a'], read: true })).done, ['a'])
  slow.open()
  await w.settle()
  assert.deepEqual([w.item('a').rev, w.item('a').read], ['a2', true])
  // Looked up once more, and then Gmail's word stands.
  await w.pass(MINUTE * 2)
  assert.equal(w.item('a').read, true)
  w.mailbox.mark('a', true)
  await w.pass(MINUTE * 2)
  assert.equal(w.item('a').read, false)
  agrees(w)
})

test('a mail that comes while its thread is marked: what Gmail says in the end is what shows', limit, async () => {
  const w = world({ mailbox: three() })
  await w.begin()
  w.after = async ({ name }) => {
    if (name === 'modify') w.mailbox.put({ id: 'a', messages: [message('a', { ago: 10 }), message('a2', { ago: 0, labels: unread })] })
  }
  await w.source.setRead({ ids: ['a'], read: true })
  await w.settle()
  assert.equal(w.item('a').read, true)
  await w.pass(MINUTE * 2)
  assert.deepEqual([w.item('a').rev, w.item('a').read], ['a2', false])
  agrees(w)
})

test('marked again on the phone while the answer to a mark is on its way: found at the next look', limit, async () => {
  const w = world({ mailbox: three() })
  await w.begin()
  const held = gate()
  w.after = ({ name }) => (name === 'modify' ? held : undefined)
  const answer = w.source.setRead({ ids: ['a'], read: true })
  await w.settle()
  w.mailbox.mark('a', true)
  // The look reads what is right, but cannot know that the mark was before it; and its history is after both.
  const slow = gate()
  w.after = ({ name }) => (name === 'modify' ? held : name === 'thread' ? slow : undefined)
  await w.pass(MINUTE * 2)
  held.open()
  await answer
  slow.open()
  await w.settle()
  assert.equal(w.item('a').read, true)
  await w.pass(MINUTE * 2)
  assert.equal(w.item('a').read, false)
  // Settled: no thread is read any more.
  const reads = w.count('thread')
  await w.pass(MINUTE * 10)
  assert.equal(w.count('thread'), reads)
  agrees(w)
})

test('two marks at once on one mail go in their order, and the last one stands', limit, async () => {
  const w = world({ mailbox: three() })
  await w.begin()
  const first = gate()
  let n = 0
  w.before = ({ name }) => (name === 'modify' && n++ === 0 ? first : undefined)
  const both = [w.source.setRead({ ids: ['a'], read: true }), w.source.setRead({ ids: ['a'], read: false })]
  await w.settle()
  assert.deepEqual([w.count('modify'), w.item('a').read], [1, false])
  first.open()
  assert.deepEqual((await Promise.all(both)).map((x) => x.done), [['a'], ['a']])
  assert.deepEqual(w.asked.filter((a) => a.name === 'modify').map((a) => JSON.parse(a.body)), [{ removeLabelIds: ['UNREAD'] }, { addLabelIds: ['UNREAD'] }])
  await w.pass(MINUTE * 2)
  assert.deepEqual([w.item('a').read, w.mailbox.thread('a').messages[0].labelIds.includes('UNREAD')], [false, true])
  agrees(w)

  // The first is refused and the second is taken; then the second is refused, and what the first made stays.
  for (const [refused, end] of [[0, true], [1, false]]) {
    await w.source.setRead({ ids: ['b'], read: true })
    n = 0
    w.before = async ({ name }) => (name === 'modify' && n++ === refused ? no(403, 'domainPolicy') : undefined)
    const [one, two] = await Promise.all([w.source.setRead({ ids: ['b'], read: false }), w.source.setRead({ ids: ['b'], read: true })])
    assert.deepEqual([one.done.length, two.done.length], refused === 0 ? [0, 1] : [1, 0])
    await w.settle()
    assert.equal(w.item('b').read, end)
    agrees(w)
  }
})

test('a mark Gmail refuses after a look already saw something else: the item is what Gmail said last', limit, async () => {
  const w = world({ mailbox: three() })
  await w.begin()
  const held = gate()
  w.before = async ({ name }) => (name === 'modify' ? (await held, no(403, 'domainPolicy')) : undefined)
  const answer = w.source.setRead({ ids: ['a'], read: false })
  // Read on the phone meanwhile, with a new mail in it.
  w.mailbox.put({ id: 'a', messages: [message('a', { ago: 10 }), message('a2', { ago: 0 })] })
  await w.pass(MINUTE * 2)
  assert.deepEqual([w.item('a').rev, w.item('a').read], ['a2', false], 'the mark still shows')
  held.open()
  const { done, refused } = await answer
  assert.deepEqual([done, refused.map((x) => [x.id, x.reason])], [[], [['a', 'refused']]])
  await w.settle()
  assert.equal(w.item('a').read, true)
  agrees(w)
})

test('a mark whose answer never came is looked up soon, whichever way it went', limit, async () => {
  for (const taken of [true, false]) {
    const w = world({ mailbox: three() })
    await w.begin()
    w[taken ? 'after' : 'before'] = async ({ name }) => {
      if (name === 'modify') throw new TypeError('gone')
    }
    const { refused } = await w.source.setRead({ ids: ['a'], read: true })
    assert.deepEqual(refused.map((x) => x.reason), ['offline'])
    await w.settle()
    assert.equal(w.item('a').read, false, 'it goes back')
    await w.pass(11_000)
    assert.equal(w.item('a').read, taken)
    agrees(w)
  }
})

test('Retry-After in both forms: nothing at all is asked until then, a mark is refused with the time', limit, async () => {
  for (const [header, ms] of [['600', 600_000], [new Date(START + 2 * MINUTE + 900_000).toUTCString(), 900_000]]) {
    const w = world({ mailbox: three() })
    await w.begin()
    let on = true
    w.before = async () => (on ? no(429, 'rateLimitExceeded', { 'retry-after': header, date: new Date(w.clock.wall).toUTCString() }) : undefined)
    await w.pass(MINUTE * 2)
    const at = w.asked.length
    assert.deepEqual([state(w).state, state(w).why], ['error', 'wait'])
    assert.deepEqual(ids(w).length, 3, 'the last list stays')
    assert.deepEqual((await w.source.setRead({ ids: ['a'], read: true })).refused.map((x) => x.reason), ['busy'])
    await assert.rejects(w.source.content({ id: 'a', rev: 'a' }), (e) => e.code === 'unavailable' && e.reason === 'busy' && e.retryMs > 0)
    await w.pass(ms - 20_000)
    assert.equal(w.asked.length, at)
    on = false
    await w.pass(MINUTE)
    assert.ok(w.asked.length > at)
    assert.deepEqual([state(w).state, w.item('a').read], ['ok', false])
    agrees(w)
  }
})

test('waiting grows on limits, on Google’s faults and out of reach, up to its end; looks never pile up', limit, async () => {
  for (const [name, answer, first, most] of [
    ['429', () => no(429, 'rateLimitExceeded'), 60, 3_600],
    ['403', () => no(403, 'userRateLimitExceeded'), 60, 3_600],
    ['503', () => no(503, 'backendError'), 60, 3_600],
    ['no network', () => { throw new TypeError('down') }, 30, 600],
    ['no JSON', () => new Response('<html>', { status: 200 }), 300, 3_600],
  ]) {
    const w = world({ mailbox: three() })
    await w.begin()
    w.before = async () => answer()
    await w.pass(DAY)
    const at = w.asked.slice(w.names().lastIndexOf('thread') + 1).map((a) => a.at / 1000)
    const waits = at.slice(1).map((x, n) => Math.round(x - at[n]))
    assert.deepEqual(waits.slice(0, 3), [first, Math.min(first * 2, most), Math.min(first * 4, most)], name)
    assert.ok(waits.every((x, n) => x <= most && x >= (waits[n - 1] ?? 0)), name)
    assert.equal(waits.at(-1), most, name)
    w.before = async () => {}
    await w.pass(3_600_000)
    assert.equal(state(w).state, 'ok', name)
    agrees(w)
  }
  // Slower than the time between two looks: the next one waits for it.
  const w = world({ mailbox: three() })
  await w.begin()
  const slow = gate()
  w.before = () => slow
  await w.pass(MINUTE * 30)
  assert.equal(w.count('history'), 1)
  slow.open()
})

test('no hot loop in any state, signed out included', limit, async () => {
  const out = world({ kept: { clientId: 'x' }, mailbox: three() })
  await out.begin()
  await out.pass(DAY)
  assert.deepEqual([out.asked.length, state(out).state, out.clock.timers.size], [0, 'signedOut', 0])
  const ended = world({ mailbox: three() })
  ended.r.refresh = async () => {
    throw Object.assign(new Error('x'), { code: 'failed', reason: 'invalidGrant' })
  }
  await ended.begin()
  await ended.pass(DAY)
  assert.deepEqual([ended.asked.length, state(ended).state, state(ended).why], [0, 'signedOut', 'ended'])
  const lost = world({ mailbox: three(), values: { from: 'label', label: 'Nowhere' } })
  await lost.begin()
  await lost.pass(60 * MINUTE)
  assert.ok(lost.asked.length < 80, String(lost.asked.length))
  const none = world({ mailbox: three(), values: { from: 'label', label: ' ' } })
  await none.begin()
  await none.pass(60 * MINUTE)
  assert.equal(none.asked.length, 0)
})

test('Sign out: the list is gone at once, here, in the storage and for what still runs', limit, async () => {
  const w = world({ mailbox: three() })
  await w.begin()
  await w.pass(5_000)
  assert.ok(w.store.data.size > 0)
  w.mailbox.put(thread('d', { ago: 0 }))
  const slow = gate()
  w.after = ({ name }) => (name === 'thread' || name === 'modify' || name === 'whole' ? slow : undefined)
  await w.pass(MINUTE * 2)
  const [mark, text] = [w.source.setRead({ ids: ['a'], read: true }), w.source.content({ id: 'b', rev: 'b' })]
  await w.settle()
  await w.r.account.signOut()
  slow.open()
  await w.settle()
  assert.deepEqual([ids(w), state(w).state, state(w).at, w.store.data.size], [[], 'signedOut', null, 0])
  assert.deepEqual([(await mark).refused.map((x) => x.reason), await text], [['signedOut'], null])
  assert.equal(state(w).text, 'Not signed in to Google.', 'nothing that was given up is an error')
  await w.pass(DAY)
  assert.deepEqual([ids(w), w.store.data.size], [[], 0])
  agrees(w)

  // A storage that cannot be read just then: tried again until all of it is gone.
  const shut = world({ mailbox: three() })
  await shut.begin()
  await shut.pass(5_000)
  shut.store.fail = () => {
    throw new Error('shut')
  }
  await shut.r.account.signOut()
  await shut.pass(MINUTE)
  assert.ok(shut.store.data.size > 0)
  shut.store.fail = () => {}
  await shut.pass(10 * MINUTE)
  assert.equal(shut.store.data.size, 0)
})

test('another account: nothing of the last one stays, even when an answer for it comes late', limit, async () => {
  const w = world({ mailbox: three() })
  await w.begin()
  await w.pass(5_000)
  w.mailbox.put(thread('d', { ago: 0 }))
  const slow = gate()
  w.after = ({ name }) => (name === 'thread' ? slow : undefined)
  await w.pass(MINUTE * 2)
  // The new one's mailbox.
  const old = w.r.gmail
  const next = world({ mailbox: box(thread('z', { from: 'Tom <tom@harbor.example>', to: 'mira@harbor.example' })) })
  next.mailbox.email = 'mira@harbor.example'
  w.r.gmail = (token, name, signal, args, o) => (token.startsWith('AT-new') ? next.r.gmail(token.replace('AT-new', 'AT-w'), name, signal, args, o) : old(token, name, signal, args, o))
  const token = (await next.r.refresh()).accessToken.replace('AT-w', 'AT-new')
  await w.r.account.signIn()
  w.r.asked.at(-1).yes(w.r.token(token, { grant: 'G-9' }))
  await w.settle()
  slow.open()
  await w.pass(5_000)
  assert.deepEqual(ids(w), ['z'])
  assert.ok(![...w.store.data.values()].some((v) => v.includes('Subject a')))
  agrees(w)
})

test('a mark that waits for its turn is never sent for another account', limit, async () => {
  const w = world({ mailbox: three() })
  await w.begin()
  const held = gate()
  w.before = ({ name }) => (name === 'modify' ? held : undefined)
  const many = Array.from({ length: 5 }, () => ['a', 'b', 'c'].map((id) => w.source.setRead({ ids: [id], read: true }))).flat()
  await w.settle()
  await w.r.account.signIn()
  w.r.gmail = async () => ({ emailAddress: 'mira@harbor.example' })
  w.r.asked.at(-1).yes(w.r.token('AT-none', { grant: 'G-9' }))
  await w.settle()
  const before = w.r.called.length
  held.open()
  for (const m of await Promise.all(many)) assert.deepEqual(m.refused.map((x) => x.reason), ['signedOut'])
  await w.settle()
  assert.ok(!w.r.called.slice(before).some((c) => c.name === 'setUnread'))
})

test('a text that waits for its turn in a full minute is not asked for another account', limit, async () => {
  const mailbox = box(...Array.from({ length: 100 }, (_, n) => thread(`t${n}`, { ago: n + 1 })))
  const w = world({ mailbox })
  await w.begin()
  const texts = Array.from({ length: 12 }, (_, n) => w.source.content({ id: `t${n}`, rev: `t${n}` }))
  await w.settle()
  const waiting = 12 - w.count('whole')
  assert.ok(waiting > 0)
  w.r.gmail = async () => ({ emailAddress: 'mira@harbor.example' })
  await w.r.account.signIn()
  w.r.asked.at(-1).yes(w.r.token('AT-none', { grant: 'G-9' }))
  await w.settle()
  const before = w.r.called.length
  await w.pass(MINUTE * 2)
  assert.equal((await Promise.all(texts)).filter((t) => t === null).length, waiting)
  assert.ok(!w.r.called.slice(before).some((c) => c.args?.full))
})

test('the same account again after Google ended the sign-in: its list stayed, and the next look is at once', limit, async () => {
  const w = world({ mailbox: three() })
  await w.begin()
  w.before = async () => json(401, {})
  const refresh = w.r.refresh
  w.r.refresh = async () => {
    throw Object.assign(new Error('x'), { code: 'failed', reason: 'invalidGrant' })
  }
  await w.pass(MINUTE * 2)
  assert.deepEqual([ids(w).length, state(w).state, state(w).why, state(w).at !== null], [3, 'signedOut', 'ended', true])
  w.r.refresh = refresh
  w.before = async () => {}
  w.mailbox.put(thread('d', { ago: 0 }))
  await w.r.account.signIn()
  w.r.asked.at(-1).yes(w.r.token((await refresh()).accessToken, { grant: 'G-2' }))
  await w.settle()
  assert.deepEqual([ids(w).length, state(w).state], [4, 'ok'])
  agrees(w)
})

test('a restart: the list is there before Gmail answers, marks included, and only what changed is read', limit, async () => {
  const w = world({ mailbox: three() })
  await w.begin()
  await w.source.setRead({ ids: ['a'], read: true })
  const { list } = w.source.snapshot({})
  const then = await w.again()
  w.mailbox.put(thread('d', { ago: 0 }))
  const slow = gate()
  then.before = () => slow
  await then.begin()
  assert.deepEqual([ids(then), then.item('a').read, state(then).at], [['a', 'b', 'c'], true, new Date(START).toISOString()])
  assert.ok(then.source.snapshot({}).list > list)
  slow.open()
  await then.settle()
  // a: Gmail's history of it moved with the mark.
  assert.deepEqual([ids(then).sort(), then.asked.filter((x) => x.name === 'thread').map((x) => x.id).sort()], [['a', 'b', 'c', 'd'], ['a', 'd']])
  agrees(then)

  // Unreachable from the start: the last list, and an error that says so.
  const off = await then.again()
  off.before = async () => {
    throw new TypeError('down')
  }
  await off.begin()
  assert.deepEqual([ids(off).length, state(off).state, state(off).why], [4, 'error', 'network'])
})

test('a stop anywhere while the list is stored: the next start has a whole list, and then the right one', limit, async () => {
  const mailbox = box(...Array.from({ length: 40 }, (_, n) => thread(`t${n}`, { ago: n + 1 })))
  const start = world({ mailbox })
  await start.begin()
  await start.pass(5_000)
  const kept = new Map(start.store.data)
  for (let n = 0; n < 40; n++) mailbox.mark(`t${n}`, true)
  for (let stopAt = 0; stopAt < 40; stopAt += 3) {
    const store = new Store()
    store.data = new Map(kept)
    const w = world({ mailbox, store })
    let writes = 0
    await w.begin()
    // From this write on nothing reaches the disk.
    store.fail = (op) => {
      if ((op === 'set' || op === 'delete') && writes++ >= stopAt) throw new Error('stopped')
    }
    await w.pass(5_000)
    store.fail = () => {}
    const next = world({ mailbox, store })
    const slow = gate()
    next.before = () => slow
    await next.begin()
    const read = new Set([...next.reader.items.values()].map((i) => i.read))
    assert.deepEqual([next.reader.items.size, read.size], [40, 1], `stopped at ${stopAt}: one list, the old or the new`)
    slow.open()
    await next.pass(5_000)
    assert.ok([...next.reader.items.values()].every((i) => i.read === false))
    const head = JSON.parse(store.data.get('list'))
    assert.deepEqual([...store.data.keys()].filter((k) => k.startsWith('part/')).sort(), head.parts.filter(Boolean).sort(), 'no part is left over')
    agrees(next)
  }
})

test('a clock that is set back or ahead, and a computer that slept', limit, async () => {
  const w = world({ mailbox: three() })
  await w.begin()
  const { list } = w.source.snapshot({})
  w.clock.wall -= 3 * DAY
  w.mailbox.now = () => START
  w.mailbox.mark('b', true)
  await w.pass(MINUTE * 2)
  assert.equal(w.item('b').read, false)
  assert.ok(w.source.snapshot({}).list > list, 'the numbers only grow')
  w.clock.wall += 400 * DAY
  const at = w.asked.length
  await w.pass(MINUTE * 2)
  assert.deepEqual(w.names().slice(at), ['history'], 'no rush, and no pause')
  agrees(w)
  // Asleep for a night: one look when it wakes, not one for each that was missed.
  w.clock.run += DAY / 3
  w.clock.wall += DAY / 3
  const slept = w.asked.length
  await w.pass(1_000)
  assert.equal(w.count('history'), w.asked.filter((x, n) => x.name === 'history' && n < slept).length + 1)
})

test('projects where the plugin is switched on and off, and events that are refused', limit, async () => {
  const w = world({ mailbox: three(), projects: ['p1', 'p2'] })
  await w.begin()
  await w.pass(1_000)
  agrees(w)
  w.source.projects(['p1'])
  await w.settle()
  let told = w.events.length
  w.mailbox.mark('b', true)
  await w.pass(MINUTE * 2)
  assert.deepEqual(w.events.slice(told).map((e) => e.project), ['p1'])
  w.source.projects(['p1', 'p2'])
  await w.settle()
  assert.deepEqual([w.events.at(-1).project, w.events.at(-1).event], ['p2', 'sync'])
  agrees(w)

  // Refused as `limited`: said again once it may be, as a sync, with what changed until then in it.
  told = w.events.length
  let refuse = 2
  w.onEmit = async (project) => {
    if (project === 'p1' && refuse-- > 0) throw Object.assign(new Error('x'), { code: 'limited', retryMs: 3_000 })
  }
  w.mailbox.mark('c', true)
  await w.pass(MINUTE * 2)
  assert.deepEqual(w.events.slice(told).map((e) => [e.project, e.event]), [['p2', 'items']])
  await w.pass(10_000)
  assert.deepEqual(w.events.slice(told).map((e) => [e.project, e.event]), [['p2', 'items'], ['p1', 'sync']])
  agrees(w)
})

test('From: Primary, a label in any case, one that is missing, and a name that is not written yet', limit, async () => {
  const mailbox = box(thread('a', { labels: ['INBOX', 'CATEGORY_UPDATES'] }), thread('b', { ago: 61 }), thread('c', { ago: 62, labels: ['Label_7'] })).label({ id: 'Label_7', name: 'Work/Clients' })
  const w = world({ mailbox })
  await w.begin()
  await w.pass(1_000)
  assert.deepEqual([ids(w), w.item('a').labels], [['a', 'b'], ['Updates']])

  const told = w.events.length
  w.set({ from: 'primary' })
  await w.pass(1_000)
  assert.deepEqual([ids(w), w.source.describe().scope], [['b'], 'Inbox, Primary only, last 7 days'])
  assert.ok(w.events.slice(told).some((e) => e.event === 'sync'), 'so that Inbox asks what it is now')

  w.set({ from: 'label', label: ' work/clients' })
  await w.pass(1_000)
  assert.deepEqual([ids(w), w.item('c').place, w.source.describe().scope], [['c'], 'work/clients', 'Label “work/clients”, last 7 days'])

  w.set({ label: 'Wrok' })
  await w.pass(1_000)
  assert.deepEqual([ids(w), state(w).state, state(w).why, state(w).text], [[], 'error', 'noLabel', 'Gmail has no label “Wrok”'])
  assert.deepEqual([w.source.problem.why, w.source.problem.title], ['noLabel', 'Gmail has no label “Wrok”'])
  // Made in Gmail meanwhile.
  mailbox.label({ id: 'Label_7', name: 'Work/Clients' }, { id: 'Label_8', name: 'Wrok' })
  mailbox.put(thread('d', { labels: ['Label_8'] }))
  await w.pass(MINUTE * 2)
  assert.deepEqual([ids(w), state(w).state, w.source.problem], [['d'], 'ok', null])
  // Renamed there: the list of it stays, and it is said.
  mailbox.label({ id: 'Label_8', name: 'Other' })
  mailbox.mark('d', true)
  await w.pass(MINUTE * 2)
  assert.deepEqual([ids(w), state(w).why], [['d'], 'noLabel'])

  w.set({ label: '' })
  await w.pass(1_000)
  assert.deepEqual([ids(w), state(w).why, w.source.problem.title], [[], 'pickLabel', 'Which label?'])
  // A system label is none of the person's.
  w.set({ label: 'INBOX' })
  await w.pass(1_000)
  assert.equal(state(w).why, 'noLabel')
  w.set({ from: 'inbox' })
  await w.pass(1_000)
  assert.deepEqual([ids(w), state(w).state], [['a', 'b'], 'ok'])
  agrees(w)
})

test('which mail is changed while a look at the other runs', limit, async () => {
  const w = world({ mailbox: box(thread('a'), thread('c', { labels: ['Label_7'] })).label({ id: 'Label_7', name: 'Work' }) })
  const slow = gate()
  w.after = ({ name }) => (name === 'thread' ? slow : undefined)
  await w.begin()
  w.set({ from: 'label', label: 'Work' })
  await w.settle()
  slow.open()
  await w.pass(1_000)
  assert.deepEqual([ids(w), state(w).state], [['c'], 'ok'])
  agrees(w)
})

test('a text: whole, only when switched on, only of the mail that was asked for', limit, async () => {
  const w = world({ mailbox: box({ id: 'a', messages: [message('a', { ago: 9, text: 'First.\r\n\r\n\r\nBye' }), message('a2', { ago: 5, text: 'Mine', labels: ['SENT'] }), message('a3', { ago: 1, text: 'Last' })] }) })
  await w.begin()
  const got = await w.source.content({ id: 'a', rev: 'a3' })
  assert.deepEqual(got, {
    rev: 'a3',
    parts: [
      { time: new Date(START - 9 * MINUTE).toISOString(), from: 'Mira', text: 'First.\n\nBye' },
      { time: new Date(START - 5 * MINUTE).toISOString(), from: 'Mira', mine: true, text: 'Mine' },
      { time: new Date(START - MINUTE).toISOString(), from: 'Mira', text: 'Last' },
    ],
  })
  assert.equal(await w.source.content({ id: 'a', rev: 'a' }), null, 'another by now')
  assert.equal(await w.source.content({ id: 'zz', rev: 'a' }), null)
  await assert.rejects(w.source.content({}), { code: 'badParams' })

  // Switched off while it is fetched, and then nothing is even asked.
  const slow = gate()
  w.after = ({ name }) => (name === 'whole' ? slow : undefined)
  const late = w.source.content({ id: 'a', rev: 'a3' })
  await w.settle()
  const told = w.events.length
  w.set({ fullText: false })
  slow.open()
  assert.equal(await late, null)
  await w.settle()
  assert.deepEqual([w.events.slice(told).map((e) => e.event), w.source.describe().can], [['sync'], ['setRead', 'signIn']])
  const at = w.count('whole')
  assert.equal(await w.source.content({ id: 'a', rev: 'a3' }), null)
  assert.equal(w.count('whole'), at)

  w.set({ fullText: true })
  let failed
  for (let n = 0; n < 30 && !failed; n++) await w.source.content({ id: 'a', rev: 'a3' }).catch((e) => (failed = e))
  assert.deepEqual([failed.code, failed.retryMs > 0], ['limited', true])
  // Text is never kept.
  await w.pass(5_000)
  assert.ok(![...w.store.data.values()].some((v) => v.includes('First.')))

  const long = world({ mailbox: box({ id: 'a', messages: Array.from({ length: 12 }, (_, n) => message(`m${n}`, { ago: 50 - n, text: `${n}:${'x'.repeat(12_000)}` })) }) })
  await long.begin()
  const cut = await long.source.content({ id: 'a', rev: 'm11' })
  assert.deepEqual([cut.cut, cut.parts.map((p) => p.text.split(':')[0]), cut.parts.every((p) => p.text.length <= 10_000)], [true, ['0', '8', '9', '10', '11'], true])
})

test('a mail that is broken, hostile or huge costs itself alone', limit, async () => {
  const good = thread('good', { ago: 1 })
  const w = world({
    mailbox: box(
      good,
      { id: 'noparts', messages: [{ id: 'x1', labelIds: ['INBOX'], internalDate: String(START - 9) }] },
      { id: 'odd', messages: [{ id: 'x2', labelIds: ['INBOX', null, 7], internalDate: String(START - 9), snippet: 7, payload: { headers: [null, { name: 'Subject' }, { name: 'From', value: {} }] } }] },
      thread('html', { subject: '<img src=x onerror=alert(1)>', from: '<<>> <script>', text: '<b>' }),
      thread('long', { subject: 'x'.repeat(1e6), from: `${'"'.repeat(1e5)}<a@b.c>`, to: '<,'.repeat(5e5) }),
    ),
  })
  w.after = async ({ name, id }) => {
    if (name === 'thread' && id === 'html') return new Response('{"id":', { status: 200 })
  }
  await w.begin()
  assert.deepEqual([ids(w).sort(), state(w).state], [['good', 'long', 'noparts', 'odd'], 'ok'])
  assert.equal(w.item('noparts').title, 'No subject')
  assert.equal(w.item('long').title.length, LIMITS.title)
  // It is not read again and again, but once it is another.
  const reads = () => w.asked.filter((a) => a.id === 'html').length
  await w.pass(60 * MINUTE)
  assert.equal(reads(), 1)
  w.after = async () => {}
  w.mailbox.mark('html', true)
  await w.pass(2 * MINUTE)
  assert.deepEqual([reads(), w.item('html').title], [2, '<img src=x onerror=alert(1)>'])
  agrees(w)
})

test('what it refuses, and what it never says', limit, async () => {
  const w = world({ mailbox: three() })
  await w.begin()
  for (const bad of [undefined, {}, { ids: [], read: true }, { ids: [1], read: true }, { ids: ['a'], read: 'yes' }, { ids: Array(101).fill('a'), read: true }]) {
    await assert.rejects(w.source.setRead(bad), { code: 'badParams' })
  }
  assert.throws(() => w.source.snapshot({ after: 7 }), { code: 'badParams' })
  for (const after of ['', 'x', '1.200', `${w.source.snapshot({}).list}.9999`]) assert.ok(Array.isArray(w.source.snapshot({ after }).items))
  w.store.fail = (op, key) => {
    if (op !== 'get') throw new Error(`Subject a ${key}`)
  }
  w.mailbox.mark('a', false)
  await w.pass(5 * MINUTE)
  assert.ok(w.warned.length > 0)
  assert.ok(w.warned.every((x) => !/Subject|harbor|G-1|AT-/.test(x)))
})

test('the largest page and the largest event fit one message, and every item passes Inbox’s check', limit, async () => {
  const wide = '\u4e2d'
  const own = Array.from({ length: 12 }, (_, n) => ({ id: `Label_${n}`, name: `${n}${wide.repeat(60)}` }))
  const w = world({
    mailbox: box(
      ...Array.from({ length: 200 }, (_, n) =>
        thread(`${'t'.repeat(60)}${n}`, { ago: n + 1, subject: wide.repeat(400), text: wide.repeat(500), from: `${wide.repeat(200)} <${'a'.repeat(240)}@b.example>`, labels: [...unread, ...own.map((l) => l.id)] }),
      ),
    ).label(...own),
    values: { from: 'inbox' },
  })
  await w.begin()
  await w.pass(5 * MINUTE)
  const page = w.source.snapshot({})
  assert.equal(page.items.length, 200)
  assert.ok(new TextEncoder().encode(JSON.stringify(page)).length < LIMITS.message)
  for (const item of page.items) assert.deepEqual(itemFrom(item), item)
  // The same for what the contract lets any source send.
  const most = { id: 'i'.repeat(200), rev: 'r'.repeat(100), title: wide.repeat(300), time: '2026-12-28T10:21:00.000Z', read: false, preview: wide.repeat(400), from: { name: wide.repeat(120), address: wide.repeat(254) }, to: 'direct', mentionsMe: true, place: wide.repeat(120), labels: Array(8).fill(wide.repeat(40)) }
  assert.deepEqual(itemFrom(most), most)
  assert.ok(new TextEncoder().encode(JSON.stringify({ list: 1e15, total: 1_000, next: '1'.repeat(20), items: Array(200).fill(most), state: { state: 'error', text: wide.repeat(200), at: most.time, why: 'x'.repeat(40) } })).length < LIMITS.message)
  agrees(w)
})
