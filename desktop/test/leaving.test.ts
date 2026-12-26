import { test } from 'node:test'
import assert from 'node:assert/strict'
import { leaving } from '../src/main/leaving.ts'

const page = (id: number) => {
  const sent: string[] = []
  return { id, sent, dead: false, isDestroyed() { return this.dead }, send: (c: string) => void sent.push(c) }
}

test('only a page that keeps typed text holds its window, until it has saved', async () => {
  const l = leaving(1000)
  const p = page(1)
  assert.equal(l.ask(1), null, 'it never said so')
  l.keeps(p)
  let done = false
  const first = l.ask(1)!.then(() => void (done = true))
  assert.equal(l.ask(1) !== null, true)
  assert.deepEqual(p.sent, ['agentloft:leaving'], 'asked once')
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(done, false)
  l.saved(2)
  l.saved(1)
  await first
  // Asked anew the next time.
  void l.ask(1)
  assert.equal(p.sent.length, 2)
  l.saved(1)
})

test('a page that never answers holds it no longer than the deadline; one that is gone, not at all', async () => {
  const l = leaving(20)
  const [hung, other, dead] = [page(1), page(2), page(3)]
  for (const p of [hung, other, dead]) l.keeps(p)
  dead.dead = true
  assert.equal(l.ask(3), null)
  const all = l.all()
  l.saved(2)
  await all
  assert.deepEqual([hung.sent.length, other.sent.length, dead.sent.length], [1, 1, 0])
  const slow = leaving(60_000)
  slow.keeps(hung)
  const asked = slow.ask(1)!
  slow.gone(1)
  await asked
  assert.equal(slow.ask(1), null)
})
