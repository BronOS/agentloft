// One look, by itself: what it says about a list that never stands still, and which labels it takes.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { GmailError } from '../backend/http.js'
import { MOST, poll, searchOf } from '../backend/poll.js'

const inbox = { from: 'inbox', label: '', days: 7 }
const listener = () => {
  const said = []
  return { said, needs: () => false, tries: () => 0, labels: () => {}, listed: (threads, whole) => said.push([[...threads.keys()], whole]), beat: () => 1, got: () => {}, lost: () => {}, failed: () => {} }
}

const none = { labels: [{ id: 'INBOX', name: 'INBOX', type: 'system' }] }

test('a list that changed each time it was read may have a hole, and says so', async () => {
  let at = 100
  const asked = []
  const answers = {
    profile: () => ({ historyId: String(at) }),
    labels: () => none,
    threads: ({ page }) => (page ? { threads: [{ id: 'b', historyId: '2' }] } : { threads: [{ id: 'a', historyId: '1' }], nextPageToken: 'x' }),
    history: () => ({ history: [{}], historyId: String(++at) }),
  }
  const box = listener()
  const r = await poll({ ask: async (name, args) => (asked.push(name), answers[name](args)), scope: inbox, since: null, force: true, box })
  assert.deepEqual([r.whole, box.said, asked.filter((n) => n === 'threads').length], [false, [[['a', 'b'], false]], 6])
  // The number from before the last reading, so that the next look finds what came since.
  assert.equal(r.since, '102')
})

test('an answer that is no list fails the look; it is never an empty list', async () => {
  const look = (name, odd, box) => poll({ ask: async (n) => (n === name ? odd : n === 'labels' ? none : {}), scope: inbox, since: null, force: false, box })
  for (const [name, odd] of [['threads', null], ['threads', 'x'], ['threads', { threads: 7 }], ['labels', null], ['labels', {}], ['labels', { labels: 7 }]]) {
    const box = listener()
    await assert.rejects(look(name, odd, box), { kind: 'bad' })
    assert.deepEqual(box.said, [])
  }
  // What Gmail says of an empty one, and entries that are none.
  for (const odd of [{}, { threads: [null, { id: 7 }, { id: '../x' }] }]) {
    const box = listener()
    const r = await look('threads', odd, box)
    assert.deepEqual([r.since, r.whole, box.said], [null, true, [[[], true]]])
  }
  // Pages without an end.
  const box = listener()
  let n = 0
  const r = await poll({ ask: async (name) => (name === 'threads' ? { threads: [{ id: `t${n++ % 3}` }], nextPageToken: 'more' } : none), scope: inbox, since: null, force: true, box })
  assert.deepEqual([r.whole, box.said[0][0].length < MOST], [false, true])
})

test('threads that fail: each costs itself; five in a row end the look, unless all of them failed before', async () => {
  const threads = Array.from({ length: 40 }, (_, n) => ({ id: `t${n}`, historyId: '1' }))
  const look = async (fails, tries = () => 0) => {
    const did = { got: [], failed: [], lost: [] }
    const box = { ...listener(), needs: () => true, tries, got: (id) => did.got.push(id), failed: (id) => did.failed.push(id), lost: (id) => did.lost.push(id) }
    const ask = async (name, a) => {
      const e = name === 'thread' && fails(Number(a.thread.slice(1)))
      if (e) throw e
      return name === 'labels' ? none : name === 'threads' && !a.q.includes('is:unread') ? { threads } : {}
    }
    const r = await poll({ ask, scope: inbox, since: null, force: true, box }).catch((e) => e)
    return { ...did, r }
  }
  const fault = new GmailError('busy', 'x', { status: 500 })
  const third = await look((n) => n % 3 === 0 && fault)
  assert.deepEqual([third.got.length, third.failed.length, third.r.looked], [26, 14, 'list'])
  assert.equal((await look((n) => n === 7 && new GmailError('notFound', 'x', { status: 404 }))).lost.length, 1)
  const down = await look(() => fault)
  assert.ok(down.r === fault && down.failed.length < 10)
  // The same threads as before, last in the line: all others were read, and nothing is said of Gmail.
  const known = await look((n) => n < 20 && fault, (id) => (Number(id.slice(1)) < 20 ? 1 : 0))
  assert.deepEqual([known.got.length, known.failed.length < 10, known.r.looked, known.r.more], [20, true, 'list', false])
  // What is about all calls ends it at once.
  for (const all of [new GmailError('busy', 'x', { status: 429 }), new GmailError('busy', 'x', { status: 503, retryMs: 0 }), new GmailError('auth', 'x')]) {
    const r = await look(() => all)
    assert.deepEqual([r.r === all, r.failed], [true, []])
  }
})

test('what is asked of Gmail for each From', () => {
  const labels = [{ id: 'INBOX', name: 'Work', own: false }, { id: 'L1', name: 'work', own: true }, { id: 'L2', name: 'Work', own: true }]
  assert.deepEqual(searchOf(inbox, labels), { labels: ['INBOX'], q: 'newer_than:7d' })
  assert.deepEqual(searchOf({ ...inbox, from: 'primary', days: 30 }, labels), { labels: ['INBOX'], q: 'category:primary newer_than:30d' })
  assert.deepEqual(searchOf({ ...inbox, from: 'label', label: 'Work' }, labels).labels, ['L2'], 'as it is written first')
  assert.deepEqual(searchOf({ ...inbox, from: 'label', label: 'WORK' }, labels).labels, ['L1'])
  assert.equal(searchOf({ ...inbox, from: 'label', label: 'W' }, labels), null)
})
