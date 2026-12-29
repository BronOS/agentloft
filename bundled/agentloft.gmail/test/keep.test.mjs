// The kept list: whose it is, and that a list of somebody else is neither shown nor left.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Keep } from '../backend/keep.js'
import { Clock, gate, Store } from './world.mjs'

const entries = (n, more = {}) => Array.from({ length: n }, (_, i) => ({ id: `t${i}`, ...more }))
const always = () => true
const rig = (store = new Store()) => ({ store, clock: new Clock(), warned: [] })
const keep = (r) => new Keep({ store: r.store, time: r.clock, warn: (w) => r.warned.push(w) })
const settle = async () => {
  for (let n = 0; n < 50; n++) await new Promise(setImmediate)
}

test('kept and read again, 1,000 of the largest too; a change writes the parts it is in', async () => {
  const r = rig()
  const k = keep(r)
  // As large as `keptOf` makes them: 5 KB.
  const all = entries(1_000, { title: '\u4e2d'.repeat(1_700) })
  assert.equal(await k.save({ owner: 'O' }, all, always), true)
  const { head, entries: got } = await keep(r).load('O')
  assert.deepEqual([head.owner, got.length], ['O', 1_000])
  r.store.did = []
  await k.save({ owner: 'O' }, all.map((e, n) => (n === 7 ? { ...e, title: 'x' } : e)), always)
  assert.deepEqual(r.store.did.map((d) => d.split(/[ /]/)[0]), ['set', 'set', 'delete'])
})

test('another owner, none, or a head that is broken: nothing is answered, and all of it goes', async () => {
  for (const [owner, head] of [['P'], [null], ['O', { owner: 'O' }], ['O', 'x'], ['O', { owner: 'P', parts: [] }]]) {
    const r = rig()
    await keep(r).save({ owner: 'O' }, entries(20), always)
    if (head) await r.store.set('list', head)
    assert.equal(await keep(r).load(owner), null)
    await settle()
    assert.equal(r.store.data.size, 0)
  }
})

test('a part that is lost or broken costs its entries alone', async () => {
  const r = rig()
  await keep(r).save({ owner: 'O' }, entries(64), always)
  const [one, two] = [...r.store.data.keys()].filter((k) => k.startsWith('part/'))
  const lost = JSON.parse(r.store.data.get(one)).length + JSON.parse(r.store.data.get(two)).length
  r.store.data.delete(one)
  r.store.data.set(two, '{}')
  assert.equal((await keep(r).load('O')).entries.length, 64 - lost)
})

test('the account changes in the middle of a writing: nothing more of the old one is written, and nothing stays', async () => {
  const r = rig()
  const k = keep(r)
  let there = true
  const slow = gate()
  const set = r.store.set
  let sets = 0
  r.store.set = async (...a) => (++sets === 3 && (await slow), set(...a))
  const saving = k.save({ owner: 'O' }, entries(64), () => there)
  await settle()
  there = false
  const dropped = k.drop()
  slow.open()
  assert.equal(await saving, false)
  await dropped
  assert.deepEqual([sets, r.store.data.size], [3, 0])
})

test('a storage that does not let go: tried again, and the new account’s list is neither held up nor taken', async () => {
  const r = rig()
  const k = keep(r)
  await k.save({ owner: 'O' }, entries(20), always)
  const old = [...r.store.data.keys()].filter((x) => x.startsWith('part/'))
  r.store.fail = (op) => {
    if (op === 'delete') throw new Error('Subject')
  }
  void k.drop()
  await settle()
  assert.equal(await k.load('P'), null)
  assert.equal(await k.save({ owner: 'P' }, entries(3), always), true)
  assert.equal(r.warned.filter((w) => /Subject/.test(w)).length, 0)
  r.store.fail = () => {}
  while (r.clock.next(3_600_000)) await settle()
  assert.ok(old.every((key) => !r.store.data.has(key)))
  assert.equal((await keep(r).load('P')).entries.length, 3)
})

test('writings that fail leave no more behind than one of them, are said once, and what goes through is whole', async () => {
  const r = rig()
  const k = keep(r)
  await k.save({ owner: 'O' }, entries(64), always)
  const kept = r.store.data.size
  r.store.fail = (op, key) => {
    if (op === 'set' && key === 'list') throw new Error('full')
  }
  for (let n = 0; n < 50; n++) assert.equal(await k.save({ owner: 'O' }, entries(64, { n }), always), false)
  assert.ok(r.store.data.size <= kept + 16, String(r.store.data.size))
  assert.equal(r.warned.length, 1)
  // It lets go of nothing either: then nothing more is written.
  r.store.fail = (op, key) => {
    if (op === 'delete' || key === 'list') throw new Error('shut')
  }
  for (let n = 0; n < 50; n++) await k.save({ owner: 'O' }, entries(64, { n: -n }), always)
  assert.ok(r.store.data.size <= kept + 32)
  // The last whole list is what a start finds meanwhile.
  r.store.fail = () => {}
  assert.equal(await k.save({ owner: 'O' }, entries(64, { n: 'last' }), always), true)
  assert.equal(r.store.data.size, kept)
  assert.ok((await keep(r).load('O')).entries.every((e) => e.n === 'last'))
})
