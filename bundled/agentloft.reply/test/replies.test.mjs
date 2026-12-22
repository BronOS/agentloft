// What the backend does with the agents it watches: the button only where a reply is, and an open page told of a
// newer one. The daemon's side is a fake that records calls; each fake answer has a call cap.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Replies } from '../backend/replies.js'

const CAP = 50

function rig(replies = {}) {
  const log = []
  let calls = 0
  const io = {
    latestReply: async (terminal) => {
      if (++calls > CAP) throw new Error('latestReply called past its cap')
      log.push(['read', terminal])
      return replies[terminal] ?? null
    },
    show: (terminal, on) => void log.push(['show', terminal, on]),
    post: (terminal, message) => void log.push(['post', terminal, message]),
    close: (placement) => void log.push(['close', placement]),
  }
  const r = new Replies(io)
  r.setKinds([{ id: 'claude', replies: true }, { id: 'plain', replies: false }])
  return { r, log, replies }
}
const agent = (terminal, status, over = {}) => ({ terminal, project: 'p1', agent: 'claude', label: 'Claude Code', mark: 'C', status, queued: 0, isolated: false, ...over })
const reply = (turnId, at = '2026-12-20T12:05:00Z') => ({ markdown: `turn ${turnId}`, at, turnId })

test('the button shows only on an agent that has a reply', { timeout: 2000 }, async () => {
  const { r, log } = rig({ 1: reply('a') })
  await r.onAgents('p1', [agent(1, 'waiting'), agent(2, 'waiting')])
  assert.deepEqual(log.filter((x) => x[0] === 'show'), [['show', 1, true]])
})

test('an agent whose adapter keeps no reply is never asked', { timeout: 2000 }, async () => {
  const { r, log } = rig({ 3: reply('a') })
  await r.onAgents('p1', [agent(3, 'waiting', { agent: 'plain' })])
  assert.deepEqual(log, [])
})

test('it asks again only when the status changes, and a new turn tells the open pages', { timeout: 2000 }, async () => {
  const { r, log, replies } = rig({ 1: reply('a') })
  await r.onAgents('p1', [agent(1, 'waiting')])
  await r.onAgents('p1', [agent(1, 'waiting', { queued: 1 })])
  assert.equal(log.filter((x) => x[0] === 'read').length, 1)
  await r.onAgents('p1', [agent(1, 'busy')])
  replies[1] = reply('b', '2026-12-20T12:09:00Z')
  await r.onAgents('p1', [agent(1, 'waiting')])
  assert.deepEqual(log.at(-1), ['post', 1, { newer: { at: '2026-12-20T12:09:00Z', turnId: 'b' } }])
  assert.equal(log.filter((x) => x[0] === 'post').length, 1)
})

test('a page gets the reply for its own terminal, never another', { timeout: 2000 }, async () => {
  const { r } = rig({ 1: reply('a'), 2: reply('z') })
  await r.onAgents('p1', [agent(1, 'waiting')])
  r.opened(40, 1)
  assert.deepEqual(await r.forPage(40), { reply: reply('a'), label: 'Claude Code' })
  assert.deepEqual(await r.forPage(41), { reply: null, label: null })
})

test('an agent gone from the list loses its button, and only that project’s are forgotten', { timeout: 2000 }, async () => {
  const { r, log } = rig({ 1: reply('a'), 5: reply('q') })
  await r.onAgents('p1', [agent(1, 'waiting')])
  await r.onAgents('p2', [agent(5, 'waiting', { project: 'p2' })])
  await r.onAgents('p1', [])
  assert.deepEqual(log.filter((x) => x[0] === 'show'), [
    ['show', 1, true],
    ['show', 5, true],
    ['show', 1, false],
  ])
})

test('a reply that went away hides the button again', { timeout: 2000 }, async () => {
  const { r, log, replies } = rig({ 1: reply('a') })
  await r.onAgents('p1', [agent(1, 'waiting')])
  delete replies[1]
  await r.onAgents('p1', [agent(1, 'exited')])
  assert.deepEqual(log.filter((x) => x[0] === 'show').at(-1), ['show', 1, false])
})

test('a read that fails leaves the button as it was', { timeout: 2000 }, async () => {
  const { r, log } = rig({ 1: reply('a') })
  await r.onAgents('p1', [agent(1, 'waiting')])
  r.io.latestReply = async () => {
    throw new Error('adapter down')
  }
  await r.onAgents('p1', [agent(1, 'busy')])
  assert.deepEqual(log.filter((x) => x[0] === 'show'), [['show', 1, true]])
})

test('an agent that leaves keeps its open pages: their reply and notes stay theirs until the last one closes', { timeout: 2000 }, async () => {
  const { r, log } = rig({ 1: reply('a'), 2: reply('b') })
  await r.onAgents('p1', [agent(1, 'waiting'), agent(2, 'waiting')])
  r.opened(10, 1)
  r.opened(11, 1)
  await r.forPage(10)
  await r.onAgents('p1', [agent(2, 'waiting')])
  // The pages stay open, where the person can still send their notes to another agent.
  assert.deepEqual(log.filter((x) => x[0] === 'close'), [])
  assert.deepEqual(r.shownAt(10), { terminal: 1, project: 'p1', turnId: 'a', label: 'Claude Code' })
  // The button goes with the agent.
  assert.deepEqual(log.filter((x) => x[0] === 'show' && x[1] === 1).at(-1), ['show', 1, false])
  r.closed(10)
  assert.ok(r.shownAt(11) === null || r.shownAt(11).terminal === 1)
  r.closed(11)
  // The last page gone, nothing of the agent is kept.
  assert.equal(r.left.size, 0)
})

test('a kind not known yet is read again, once per new agent of it; a known kind without replies is not', { timeout: 2000 }, async () => {
  const { r, log } = rig({ 9: reply('a') })
  let asked = 0
  let kinds = [{ id: 'claude', replies: true }, { id: 'plain', replies: false }]
  r.io.kinds = async () => (asked++, kinds)
  await r.onAgents('p1', [agent(3, 'waiting', { agent: 'plain' })])
  await r.onAgents('p1', [agent(3, 'busy', { agent: 'plain' })])
  assert.equal(asked, 0)
  kinds = [...kinds, { id: 'codex', replies: true }]
  await r.onAgents('p1', [agent(9, 'busy', { agent: 'codex' })])
  assert.equal(asked, 1)
  assert.deepEqual(log.filter((x) => x[0] === 'show'), [['show', 9, true]])
  await r.onAgents('p1', [agent(9, 'waiting', { agent: 'codex' })])
  assert.equal(asked, 1)
})

test('waiting for a terminal ends when it comes, or at the bound', { timeout: 2000 }, async () => {
  const { r } = rig({ 1: reply('a') })
  const coming = r.whenKnown(1, 1000)
  await r.onAgents('p1', [agent(1, 'waiting')])
  assert.equal(await coming, true)
  assert.equal(await r.whenKnown(1, 1000), true)
  const t0 = Date.now()
  assert.equal(await r.whenKnown(2, 30), false)
  assert.ok(Date.now() - t0 >= 25)
})

test('a reply under a new turn id that is not later than the last one seen is not announced', { timeout: 2000 }, async () => {
  const { r, log, replies } = rig({ 1: reply('b', '2026-12-20T12:09:00Z') })
  await r.onAgents('p1', [agent(1, 'waiting')])
  // A retried hook: an older reply comes back with a new random turn id.
  replies[1] = reply('c', '2026-12-20T12:05:00Z')
  await r.onAgents('p1', [agent(1, 'busy')])
  // The same time, another id: not later either.
  replies[1] = reply('d', '2026-12-20T12:09:00Z')
  await r.onAgents('p1', [agent(1, 'waiting')])
  assert.deepEqual(log.filter((x) => x[0] === 'post'), [])
  // A later one is announced, measured against the latest seen, not the last read.
  replies[1] = reply('e', '2026-12-20T12:07:00Z')
  await r.onAgents('p1', [agent(1, 'busy')])
  replies[1] = reply('f', '2026-12-20T12:10:00Z')
  await r.onAgents('p1', [agent(1, 'waiting')])
  assert.deepEqual(log.filter((x) => x[0] === 'post'), [['post', 1, { newer: { at: '2026-12-20T12:10:00Z', turnId: 'f' } }]])
})

test('the reply a page was given counts as seen', { timeout: 2000 }, async () => {
  const { r, log, replies } = rig({ 1: reply('a', '2026-12-20T12:00:00Z') })
  await r.onAgents('p1', [agent(1, 'waiting')])
  r.opened(40, 1)
  replies[1] = reply('b', '2026-12-20T12:09:00Z')
  await r.forPage(40)
  replies[1] = reply('c', '2026-12-20T12:01:00Z')
  await r.onAgents('p1', [agent(1, 'busy')])
  assert.deepEqual(log.filter((x) => x[0] === 'post'), [])
})

test('a view’s notes belong to the reply its pages were last given', { timeout: 2000 }, async () => {
  const { r, replies } = rig({ 1: reply('a', '2026-12-20T12:00:00Z') })
  await r.onAgents('p1', [agent(1, 'waiting')])
  r.opened(40, 1)
  assert.equal(r.shownAt(40), null)
  await r.forPage(40)
  // A newer reply read by the backend does not move what the page shows.
  replies[1] = reply('b', '2026-12-20T12:09:00Z')
  await r.onAgents('p1', [agent(1, 'busy')])
  assert.deepEqual(r.shownAt(40), { terminal: 1, project: 'p1', turnId: 'a', label: 'Claude Code' })
  await r.forPage(40)
  assert.equal(r.shownAt(40).turnId, 'b')
  assert.equal(r.shownAt(41), null)
  r.closed(40)
  assert.equal(r.shownAt(40), null)
})

test('while its agent works the button stays, and a page gets the last finished reply', { timeout: 2000 }, async () => {
  const { r, log, replies } = rig({ 1: reply('a') })
  await r.onAgents('p1', [agent(1, 'waiting')])
  // A new turn: the adapter has no reply for it yet.
  delete replies[1]
  await r.onAgents('p1', [agent(1, 'busy')])
  assert.deepEqual(log.filter((x) => x[0] === 'show'), [['show', 1, true]])
  r.opened('v1', 1)
  assert.deepEqual((await r.forPage('v1', 4)).reply, reply('a'))
  assert.equal(r.latestTurn(1), 'a')
  await r.onAgents('p1', [agent(1, 'needsYou')])
  assert.deepEqual(log.filter((x) => x[0] === 'show'), [['show', 1, true]])
  // The turn ended with a reply: that one is the latest.
  replies[1] = reply('b', '2026-12-20T12:09:00Z')
  await r.onAgents('p1', [agent(1, 'waiting')])
  assert.equal(r.latestTurn(1), 'b')
})

test('a turn that ended with no reply hides the button', { timeout: 2000 }, async () => {
  const { r, log, replies } = rig({ 1: reply('a') })
  await r.onAgents('p1', [agent(1, 'waiting')])
  delete replies[1]
  await r.onAgents('p1', [agent(1, 'busy')])
  await r.onAgents('p1', [agent(1, 'waiting')])
  assert.deepEqual(log.filter((x) => x[0] === 'show'), [['show', 1, true], ['show', 1, false]])
  assert.equal(r.latestTurn(1), undefined)
})

test('a page can be given an earlier reply of its own terminal, by its turn', { timeout: 2000 }, async () => {
  const { r } = rig({ 1: reply('b') })
  await r.onAgents('p1', [agent(1, 'waiting')])
  r.opened('v1', 1)
  await r.forPage('v1', 4)
  assert.deepEqual(r.give('v1', 4, 'a'), { terminal: 1, project: 'p1', label: 'Claude Code' })
  assert.equal(r.shownAt('v1', 4)?.turnId, 'a')
  assert.equal(r.give('nope', 4, 'a'), null)
})
