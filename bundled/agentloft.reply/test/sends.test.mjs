// The sends whose outcome has not come yet, kept in the plugin's store: given back once, and the oldest forgotten past
// the cap.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { SENDS, SENDS_MAX, Sends, sendKey } from '../backend/sends.js'

function store() {
  const m = new Map()
  return {
    m,
    get: async (key) => (m.has(key) ? { value: structuredClone(m.get(key)), revision: '1' } : null),
    set: async (key, value) => (m.set(key, structuredClone(value)), { revision: '1' }),
    delete: async (key) => void m.delete(key),
  }
}
const sent = (n) => ({ project: 'p1', key: 'notes:7:t1', sent: [{ text: `n${n}`, at: '2026-12-20T12:00:00.000Z' }] })

test('a send is given back once, then forgotten; one never remembered is null', { timeout: 2000 }, async () => {
  const s = store()
  await new Sends(s).remember('s1', sent(1))
  // Another backend on the same store: one started again.
  const again = new Sends(s)
  assert.deepEqual(await again.take('s1'), sent(1))
  assert.equal(await again.take('s1'), null)
  assert.equal(await again.take('nope'), null)
  assert.deepEqual([...s.m.keys()], [SENDS])
  assert.deepEqual(s.m.get(SENDS), [])
})

test('past the cap the oldest sends are forgotten, keys and all', { timeout: 2000 }, async () => {
  const s = store()
  const sends = new Sends(s)
  await Promise.all(Array.from({ length: SENDS_MAX + 3 }, (_, i) => sends.remember(`s${i}`, sent(i))))
  assert.equal(s.m.get(SENDS).length, SENDS_MAX)
  assert.equal(s.m.get(SENDS)[0], 's3')
  for (const i of [0, 1, 2]) assert.equal(s.m.has(sendKey(`s${i}`)), false)
  assert.deepEqual(await sends.take(`s${SENDS_MAX + 2}`), sent(SENDS_MAX + 2))
})
