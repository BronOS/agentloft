// One look, by itself: what it says about a list that never stands still, and which labels it takes.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { MOST, poll, searchOf } from '../backend/poll.js'

const inbox = { from: 'inbox', label: '', days: 7 }
const listener = () => {
  const said = []
  return { said, needs: () => false, labels: () => {}, listed: (ids, whole) => said.push([ids, whole]), beat: () => 1, got: () => {}, lost: () => {}, spoiled: () => {} }
}

test('a list that changed each time it was read may have a hole, and says so', async () => {
  let at = 100
  const asked = []
  const answers = {
    profile: () => ({ historyId: String(at) }),
    labels: () => ({}),
    threads: ({ page }) => (page ? { threads: [{ id: 'b', historyId: '2' }] } : { threads: [{ id: 'a', historyId: '1' }], nextPageToken: 'x' }),
    history: () => ({ history: [{}], historyId: String(++at) }),
  }
  const box = listener()
  const r = await poll({ ask: async (name, args) => (asked.push(name), answers[name](args)), scope: inbox, since: null, force: true, box })
  assert.deepEqual([r.whole, box.said, asked.filter((n) => n === 'threads').length], [false, [[['a', 'b'], false]], 6])
  // The number from before the last reading, so that the next look finds what came since.
  assert.equal(r.since, '102')
})

test('answers of odd shapes are an empty list, never a failure', async () => {
  for (const odd of [null, {}, { threads: 7 }, { threads: [null, { id: 7 }, { id: '../x' }] }]) {
    const box = listener()
    const r = await poll({ ask: async (name) => (name === 'threads' ? odd : null), scope: inbox, since: null, force: false, box })
    assert.deepEqual([r.since, r.whole, box.said], [null, true, [[[], true]]])
  }
  // Pages without an end.
  const box = listener()
  let n = 0
  const r = await poll({ ask: async (name) => (name === 'threads' ? { threads: [{ id: `t${n++ % 3}` }], nextPageToken: 'more' } : {}), scope: inbox, since: null, force: true, box })
  assert.deepEqual([r.whole, box.said[0][0].length < MOST], [false, true])
})

test('what is asked of Gmail for each From', () => {
  const labels = [{ id: 'INBOX', name: 'Work', own: false }, { id: 'L1', name: 'work', own: true }, { id: 'L2', name: 'Work', own: true }]
  assert.deepEqual(searchOf(inbox, labels), { labels: ['INBOX'], q: 'newer_than:7d' })
  assert.deepEqual(searchOf({ ...inbox, from: 'primary', days: 30 }, labels), { labels: ['INBOX'], q: 'category:primary newer_than:30d' })
  assert.deepEqual(searchOf({ ...inbox, from: 'label', label: 'Work' }, labels).labels, ['L2'], 'as it is written first')
  assert.deepEqual(searchOf({ ...inbox, from: 'label', label: 'WORK' }, labels).labels, ['L1'])
  assert.equal(searchOf({ ...inbox, from: 'label', label: 'W' }, labels), null)
})
