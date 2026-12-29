// What was put off: when it ends, what is kept, and what is forgotten.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Snoozes } from '../backend/state.js'
import { item, START } from './rig.mjs'

const HOUR = 3_600_000
const DAY = 24 * HOUR
const store = () => {
  const s = { kept: undefined, get: async () => (s.kept === undefined ? null : { value: s.kept }), set: async (_, v) => void (s.kept = JSON.parse(JSON.stringify(v))) }
  return s
}
const started = async (s) => {
  const z = new Snoozes(s)
  await z.load()
  return z
}
/** The sources, with one that has these items. */
const having = (items, sure = true) => ({ sure: true, get: (plugin) => (plugin === 'a' ? { sure, item: (id) => items.find((i) => i.id === id) } : undefined) })

test('an item is away until its time, by the clock alone, also after a restart', async () => {
  const [s, x] = [store(), item('x')]
  const z = await started(s)
  await z.set('a', x, START + HOUR)
  const again = await started(s)
  for (const it of [z, again]) {
    assert.ok(it.of('a', x, START + HOUR - 1))
    assert.equal(it.of('b', x, START), undefined, 'another source’s')
    // Nothing ran in between, as after a sleep.
    assert.equal(it.of('a', x, START + HOUR), undefined)
  }
  assert.equal(z.settle(having([x]), START + HOUR - 1), false)
  assert.equal(z.settle(having([x]), START + HOUR), true)
  await z.saved()
  assert.deepEqual(s.kept, [])
})

test('something new brings it back sooner, for good; that it was read elsewhere does not', async () => {
  const [s, x] = [store(), item('x')]
  const z = await started(s)
  await z.set('a', x, null)
  assert.ok(z.of('a', { ...x, read: true }, START + 300 * DAY))
  const news = { ...x, rev: 'x.2' }
  assert.equal(z.of('a', news, START), undefined)
  assert.equal(z.settle(having([news]), START), true)
  assert.equal(z.of('a', x, START), undefined)
})

test('only ids and times are kept', async () => {
  const s = store()
  const z = await started(s)
  await z.set('a', item('x', { title: 'Salary', from: { address: 'mira@harbor.example' } }), START + HOUR)
  assert.deepEqual(s.kept, [{ source: 'a', id: 'x', rev: 'x.1', until: START + HOUR }])
})

test('undo: the snooze before it is there again, or none', async () => {
  const [s, x] = [store(), item('x')]
  const z = await started(s)
  const first = await z.set('a', x, START + HOUR)
  const second = await z.set('a', x, null)
  await second()
  assert.equal(z.of('a', x, START).until, START + HOUR)
  await first()
  assert.deepEqual([z.of('a', x, START), s.kept], [undefined, []])
})

test('a snooze whose item is gone for 14 days is forgotten; not while its list is unknown, nor when it comes back', async () => {
  const [s, x] = [store(), item('x')]
  const z = await started(s)
  await z.set('a', x, null)
  z.settle(having([], false), START)
  await z.saved()
  assert.equal(s.kept[0].gone, undefined)
  z.settle(having([]), START)
  z.settle(having([x]), START + 13 * DAY)
  z.settle(having([]), START + 15 * DAY)
  z.settle(having([]), START + 29 * DAY)
  assert.ok(z.of('a', x, START + 29 * DAY))
  // Its source is off meanwhile: the same.
  assert.equal(z.settle({ sure: false, get: () => undefined }, START + 30 * DAY), false)
  assert.equal(z.settle({ sure: true, get: () => undefined }, START + 30 * DAY), true)
  await z.saved()
  assert.deepEqual(s.kept, [])
})

test('what cannot be kept is not shown as put off, and an unreadable store is never written over', async () => {
  const [s, x] = [store(), item('x')]
  const z = await started(s)
  await z.set('a', x, START + HOUR)
  const set = s.set
  s.set = async () => {
    throw new Error('full disk')
  }
  await assert.rejects(z.set('a', x, null))
  await assert.rejects(z.set('a', item('y'), null))
  assert.deepEqual([z.of('a', x, START).until, z.of('a', item('y'), START)], [START + HOUR, undefined])
  s.set = set
  await z.set('a', item('z'), null)
  assert.deepEqual(s.kept.map((k) => k.id), ['x', 'z'])
  s.get = async () => {
    throw new Error('locked')
  }
  await assert.rejects(started(s))
  s.get = async () => ({ value: [null, { source: 'a', id: 'x' }, { source: 'a', id: 'x', rev: 'r', until: 'soon' }, ...s.kept] })
  assert.ok((await started(s)).of('a', x, START))
})

test('1,000 snoozes are the most, and one of them can still be changed', async () => {
  const z = await started(store())
  for (let n = 0; n < 1_000; n++) await z.set('a', item(`i${n}`), null)
  await assert.rejects(z.set('a', item('more'), null), { code: 'full' })
  await z.set('a', item('i7'), START + HOUR)
})
