// The feed's own rules: numbers, pages, and events that are refused.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { itemFrom, eventFrom, stateFrom } from '../../../testkit/inbox-feed/reader.js'
import { readFileSync } from 'node:fs'
import { Feed } from '../backend/feed.js'
import { Clock, gate, START } from './world.mjs'

const item = (id, more = {}) => ({ id, rev: id, title: id, time: new Date(START).toISOString(), read: false, ...more })
const items = (n, more) => Array.from({ length: n }, (_, i) => item(`i${String(i).padStart(4, '0')}`, more))
const ok = { state: 'ok', text: '', at: null }

function feed(o = {}) {
  const f = { clock: new Clock(), sent: [], emit: async () => {}, ...o }
  f.feed = new Feed({
    time: f.clock,
    state: ok,
    emit: async (project, event, data) => {
      await f.emit(project, event, data)
      f.sent.push([project, event, JSON.parse(JSON.stringify(data))])
    },
  })
  void f.feed.run()
  f.settle = async () => {
    for (let n = 0; n < 20; n++) await new Promise(setImmediate)
  }
  f.pass = async (ms) => {
    await f.settle()
    const end = f.clock.run + ms
    while (f.clock.next(end)) await f.settle()
  }
  /** Sent since the last look. */
  f.news = async () => (await f.settle(), f.sent.splice(0))
  return f
}

test('the examples of testkit/inbox-feed hold for the reader the sources are tested with', () => {
  const all = JSON.parse(readFileSync(new URL('../../../testkit/inbox-feed/examples.json', import.meta.url), 'utf8'))
  for (const [kind, from] of [['items', itemFrom], ['events', eventFrom], ['states', stateFrom]]) {
    for (const { name, is, as } of all[kind]) assert.deepEqual(from(is), as, `${kind}: ${name}`)
  }
})

test('what is gone is told first, then what is new, each with the number before it', async () => {
  const f = feed()
  f.feed.set([item('a'), item('b')])
  f.feed.on(['p'])
  assert.deepEqual((await f.news()).map(([p, e]) => [p, e]), [['p', 'sync']])
  const was = f.feed.list
  f.feed.set([item('b', { read: true }), item('c')])
  const list = f.feed.list
  assert.deepEqual(await f.news(), [
    ['p', 'gone', { was, list: list - 1, ids: ['a'] }],
    ['p', 'items', { was: list - 1, list, items: [item('b', { read: true }), item('c')] }],
  ])
  f.feed.set([item('c'), item('b', { read: true })])
  assert.deepEqual([await f.news(), f.feed.list], [[], list], 'the same in another order is no change')
})

test('100 changes are items, 101 are one sync', async () => {
  for (const [n, want] of [[100, 'items'], [101, 'sync']]) {
    const f = feed()
    f.feed.set(items(300))
    f.feed.on(['p'])
    await f.news()
    f.feed.set(items(300).map((i, x) => (x < n ? { ...i, read: true } : i)))
    assert.deepEqual((await f.news()).map(([, e]) => e), [want])
  }
})

test('refused events: not before the time that was given, longer each time without one, and always a sync', async () => {
  let refuse = { retryMs: 7_000 }
  let tries = 0
  const f = feed({
    emit: async () => {
      tries++
      if (refuse) throw Object.assign(new Error('x'), refuse)
    },
  })
  f.feed.on(['p'])
  f.feed.set([item('a')])
  await f.pass(6_900)
  assert.equal(tries, 1)
  refuse = {}
  await f.pass(200)
  assert.equal(tries, 2)
  // 2, 4, 8 … seconds, and a minute at most.
  await f.pass(14_100)
  assert.equal(tries, 5)
  await f.pass(3_600_000)
  assert.ok(tries < 75, String(tries))
  // What changed meanwhile is in the one sync that goes.
  f.feed.set([item('a', { read: true })])
  refuse = null
  await f.pass(60_000)
  assert.deepEqual(await f.news(), [['p', 'sync', { list: f.feed.list, state: ok }]])
})

test('a change while an event is on its way is told after it', async () => {
  const f = feed()
  f.feed.set([item('a')])
  f.feed.on(['p'])
  await f.news()
  const slow = gate()
  f.emit = () => slow
  f.feed.set([item('a', { read: true })])
  const first = f.feed.list
  await f.settle()
  f.feed.set([item('a')])
  f.feed.set([item('a', { title: 'New' })])
  slow.open()
  const [one, two, ...more] = await f.news()
  assert.deepEqual([one[2].list, two[2].was, two[2].list, two[2].items[0].title, more], [first, first, f.feed.list, 'New', []])
})

test('one project that refuses holds up no other, and one that is off is not told', async () => {
  const f = feed({ emit: async (p) => { if (p === 'bad') throw new Error('x') } })
  f.feed.on(['bad', 'good'])
  f.feed.set([item('a')])
  assert.deepEqual((await f.news()).map(([p]) => p), ['good'])
  f.feed.on([])
  await f.pass(120_000)
  assert.deepEqual([await f.news(), f.clock.timers.size], [[], 0])
})

test('at most 40 events in any second', async () => {
  const f = feed()
  const at = []
  f.emit = async () => void at.push(f.clock.run)
  f.feed.on(Array.from({ length: 100 }, (_, n) => `p${n}`))
  await f.pass(10_000)
  assert.equal(at.length, 100)
  for (const t of at) assert.ok(at.filter((x) => x >= t && x < t + 1000).length <= 40)
})

test('the state: a sync for each change of it, none for its time alone', async () => {
  const f = feed()
  f.feed.on(['p'])
  await f.news()
  f.feed.tell({ ...ok, at: '2026-12-28T12:00:00.000Z' })
  assert.deepEqual(await f.news(), [])
  f.feed.tell({ state: 'error', text: 'Gmail cannot be reached', at: null, why: 'network' })
  assert.deepEqual((await f.news()).map(([, e, d]) => [e, d.state.why]), [['sync', 'network']])
})

test('at most 1,000 items, the newest; numbers above those of the list that was kept', () => {
  const f = feed()
  f.feed.after(START + 5e9)
  f.feed.set(items(1_200).map((i, n) => ({ ...i, time: new Date(START - n * 1000).toISOString() })))
  assert.deepEqual([f.feed.size, f.feed.page().total, f.feed.page().items[0].id, f.feed.list > START + 5e9], [1_000, 1_000, 'i0000', true])
  for (const odd of [NaN, '7', null, Infinity, -1]) f.feed.after(odd)
  assert.ok(Number.isSafeInteger(f.feed.list))
})
