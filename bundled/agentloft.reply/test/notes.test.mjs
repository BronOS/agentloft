// The notes on each reply, kept in the project's store: the caps, the oldest reply's notes dropped first, and the
// notes of one reply never another's.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { INDEX, Notes, noteKey } from '../backend/notes.js'

/** A project store in memory, with a cap on its calls. */
function stores() {
  const all = new Map()
  let calls = 0
  const of = (project) => {
    if (!all.has(project)) all.set(project, new Map())
    const m = all.get(project)
    const counted = () => {
      if (++calls > 5000) throw new Error('the store was called too often')
    }
    return {
      get: async (key) => (counted(), m.has(key) ? { value: structuredClone(m.get(key)), revision: '1' } : null),
      set: async (key, value) => (counted(), m.set(key, structuredClone(value)), { revision: '1' }),
      delete: async (key) => void (counted(), m.delete(key)),
    }
  }
  return { of, all }
}
const at = () => '2026-12-20T12:00:00.000Z'

test('notes are added, read and removed for one reply', { timeout: 2000 }, async () => {
  const s = stores()
  const n = new Notes(s.of, at)
  const k = noteKey(7, 't1')
  assert.equal(k, 'notes:7:t1')
  assert.deepEqual(await n.get('p1', k), [])
  await n.add('p1', k, { quote: '  the passage ', text: ' Cap it. ' })
  const list = await n.add('p1', k, { text: 'On the whole reply' })
  assert.deepEqual(list, [
    { quote: 'the passage', text: 'Cap it.', at: at() },
    { text: 'On the whole reply', at: at() },
  ])
  assert.deepEqual(await n.remove('p1', k, list[0]), [{ text: 'On the whole reply', at: at() }])
  assert.deepEqual(await n.remove('p1', k, list[1]), [])
  // The last note gone: no key is left behind, in the store or its index.
  assert.equal(s.all.get('p1').has(k), false)
  assert.deepEqual(s.all.get('p1').get(INDEX), [])
})

test('the notes of one reply are never another reply’s or another project’s', { timeout: 2000 }, async () => {
  const s = stores()
  const n = new Notes(s.of, at)
  await n.add('p1', noteKey(7, 't1'), { text: 'a' })
  await n.add('p1', noteKey(7, 't2'), { text: 'b' })
  await n.add('p1', noteKey(8, 't1'), { text: 'c' })
  await n.add('p2', noteKey(7, 't1'), { text: 'd' })
  assert.deepEqual((await n.get('p1', noteKey(7, 't1'))).map((x) => x.text), ['a'])
  assert.deepEqual((await n.get('p1', noteKey(7, 't2'))).map((x) => x.text), ['b'])
  assert.deepEqual((await n.get('p1', noteKey(8, 't1'))).map((x) => x.text), ['c'])
  assert.deepEqual((await n.get('p2', noteKey(7, 't1'))).map((x) => x.text), ['d'])
  await n.drop('p1', noteKey(7, 't1'), await n.get('p1', noteKey(7, 't1')))
  assert.deepEqual(await n.get('p1', noteKey(7, 't1')), [])
  assert.deepEqual((await n.get('p2', noteKey(7, 't1'))).map((x) => x.text), ['d'])
})

test('an empty note, or one past 4,000 characters, is refused; 4,000 is taken', { timeout: 2000 }, async () => {
  const n = new Notes(stores().of, at)
  const k = noteKey(7, 't1')
  await assert.rejects(n.add('p1', k, { text: '  \n ' }), { code: 'badParams', message: /empty/ })
  await assert.rejects(n.add('p1', k, { text: 'x'.repeat(4001) }), { code: 'limited', message: /4,000 characters/ })
  await assert.rejects(n.add('p1', k, { quote: 'q'.repeat(4001), text: 'ok' }), { code: 'limited', message: /4,000 characters/ })
  await assert.rejects(n.add('p1', k, { text: 7 }), { code: 'badParams' })
  assert.equal((await n.add('p1', k, { text: 'x'.repeat(4000) })).length, 1)
})

test('a reply takes 100 notes; the 101st is refused and nothing changes', { timeout: 5000 }, async () => {
  const n = new Notes(stores().of, at)
  const k = noteKey(7, 't1')
  for (let i = 0; i < 100; i++) await n.add('p1', k, { text: `n${i}` })
  await assert.rejects(n.add('p1', k, { text: 'one more' }), { code: 'limited', message: /100 notes/ })
  assert.equal((await n.get('p1', k)).length, 100)
})

test('past 200 replies with notes in a project, the one written to longest ago is dropped first', { timeout: 5000 }, async () => {
  const s = stores()
  const n = new Notes(s.of, at)
  for (let i = 0; i < 200; i++) await n.add('p1', noteKey(7, `t${i}`), { text: 'x' })
  // Writing to the first again makes the second the oldest.
  await n.add('p1', noteKey(7, 't0'), { text: 'y' })
  await n.add('p1', noteKey(7, 't200'), { text: 'z' })
  assert.deepEqual(await n.get('p1', noteKey(7, 't1')), [])
  assert.equal((await n.get('p1', noteKey(7, 't0'))).length, 2)
  const keys = [...s.all.get('p1').keys()].filter((k) => k !== INDEX)
  assert.equal(keys.length, 200)
  assert.equal(s.all.get('p1').get(INDEX).length, 200)
  // Another project's notes count apart.
  await n.add('p2', noteKey(7, 't0'), { text: 'w' })
  assert.equal((await n.get('p1', noteKey(7, 't2'))).length, 1)
})

test('notes added at once to the same reply are all kept', { timeout: 2000 }, async () => {
  const n = new Notes(stores().of, at)
  const k = noteKey(7, 't1')
  await Promise.all(Array.from({ length: 10 }, (_, i) => n.add('p1', k, { text: `n${i}` })))
  assert.equal((await n.get('p1', k)).length, 10)
})

test('a note is removed by what it is, so another window’s change never removes the wrong one', { timeout: 2000 }, async () => {
  let tick = 0
  const n = new Notes(stores().of, () => `2026-12-20T12:00:0${tick++}.000Z`)
  const k = noteKey(7, 't1')
  await n.add('p1', k, { text: 'a' })
  await n.add('p1', k, { quote: 'q', text: 'b' })
  // This window shows a, b, c and removes c (its third)...
  const shown = await n.add('p1', k, { text: 'c' })
  // ...after another window removed a.
  await n.remove('p1', k, shown[0])
  assert.deepEqual((await n.remove('p1', k, shown[2])).map((x) => x.text), ['b'])
  // One already gone leaves the rest as they are; the quote is part of what a note is.
  assert.deepEqual((await n.remove('p1', k, shown[2])).map((x) => x.text), ['b'])
  assert.deepEqual((await n.remove('p1', k, { ...shown[1], quote: undefined })).map((x) => x.text), ['b'])
  for (const bad of [1, '0', null, { text: 'b' }, { at: shown[1].at }]) {
    await assert.rejects(n.remove('p1', k, bad), { code: 'badParams' }, JSON.stringify(bad))
  }
})

test('dropping the notes a send carried keeps the ones added since, and a copy of a sent note added later', { timeout: 2000 }, async () => {
  const s = stores()
  let tick = 0
  const n = new Notes(s.of, () => `2026-12-20T12:00:0${tick++}.000Z`)
  const k = noteKey(7, 't1')
  await n.add('p1', k, { text: 'one' })
  const sent = await n.add('p1', k, { quote: 'the limiter', text: 'two' })
  await n.add('p1', k, { text: 'one' })
  await n.add('p1', k, { text: 'three' })
  const left = await n.drop('p1', k, sent)
  assert.deepEqual(left.map((x) => x.text), ['one', 'three'])
  assert.deepEqual(await n.get('p1', k), left)
  assert.deepEqual(await n.drop('p1', k, left), [])
  assert.equal(s.all.get('p1').has(k), false)
})

test('a note and its quote keep no control character but tab and newline: a page is not trusted', { timeout: 2000 }, async () => {
  const s = stores()
  const n = new Notes(s.of, at)
  const k = noteKey(7, 't1')
  const list = await n.add('p1', k, { quote: 'the \u001b[31mbell\u001b[0m\u0007\u009b', text: 'Line one\r\nline\ttwo\u007f\u0000\rthree \u009b1;2Hend' })
  // A terminal's colour or cursor sequence goes whole, not leaving its "[31m" to reach the agent.
  assert.deepEqual(list, [{ quote: 'the bell', text: 'Line one\nline\ttwo\nthree end', at: at() }])
  await assert.rejects(n.add('p1', k, { text: '\u0007\u001b' }), { code: 'badParams', message: 'The note is empty.' })
})

test('a note keeps where its passage starts, a whole number, and only with a passage', { timeout: 2000 }, async () => {
  const s = stores()
  const n = new Notes(s.of, at)
  const k = noteKey(7, 't1')
  assert.deepEqual(await n.add('p1', k, { quote: 'is retried', pos: 24, text: 'Why?' }), [
    { quote: 'is retried', pos: 24, text: 'Why?', at: at() },
  ])
  assert.deepEqual((await n.add('p1', k, { pos: 3, text: 'On the whole reply' }))[1], { text: 'On the whole reply', at: at() })
  for (const pos of [-1, 1.5, '3', null]) {
    await assert.rejects(n.add('p1', k, { quote: 'x', pos, text: 'y' }), { code: 'badParams' }, JSON.stringify(pos))
  }
})

test('a noted reply keeps its text while it has notes, and the earlier ones of a terminal are listed with their counts', { timeout: 2000 }, async () => {
  const s = stores()
  const n = new Notes(s.of, at)
  const r1 = { markdown: 'one', at: '2026-12-20T12:01:00Z', turnId: 't1' }
  await n.add('p1', noteKey(7, 't1'), { text: 'a' }, r1)
  await n.add('p1', noteKey(7, 't1'), { text: 'b' }, r1)
  await n.add('p1', noteKey(7, 't2'), { text: 'c' }, { markdown: 'two', at: '2026-12-20T12:02:00Z', turnId: 't2' })
  await n.add('p1', noteKey(8, 't9'), { text: 'other tab' }, { markdown: 'x', at: '2026-12-20T12:03:00Z', turnId: 't9' })
  assert.deepEqual(await n.reply('p1', noteKey(7, 't1')), r1)
  assert.deepEqual(await n.earlier('p1', 7, noteKey(7, 't2')), [{ turnId: 't1', at: '2026-12-20T12:01:00Z', count: 2, kept: true }])
  assert.deepEqual((await n.earlier('p1', 7)).map((e) => e.turnId), ['t2', 't1'])
  // The last note gone, its reply goes too.
  await n.remove('p1', noteKey(7, 't1'), { at: at(), text: 'a' })
  await n.remove('p1', noteKey(7, 't1'), { at: at(), text: 'b' })
  assert.equal(await n.reply('p1', noteKey(7, 't1')), null)
  assert.deepEqual(await n.earlier('p1', 7, noteKey(7, 't2')), [])
})
