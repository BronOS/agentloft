// The page offers a newer reply only when it is later than the one it shows.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { isNewer } from '../view/newer.js'

const shown = { markdown: 'x', at: '2026-12-20T12:05:00Z', turnId: 'a' }

test('a later reply is offered; the same turn, an older or an equal time is not', { timeout: 2000 }, () => {
  assert.equal(isNewer({ at: '2026-12-20T12:09:00Z', turnId: 'b' }, shown), true)
  assert.equal(isNewer({ at: '2026-12-20T12:09:00Z', turnId: 'a' }, shown), false)
  assert.equal(isNewer({ at: '2026-12-20T12:01:00Z', turnId: 'b' }, shown), false)
  assert.equal(isNewer({ at: '2026-12-20T12:05:00Z', turnId: 'b' }, shown), false)
})

test('with no reply shown, any reply is newer; a time that does not read is not', { timeout: 2000 }, () => {
  assert.equal(isNewer({ at: '2026-12-20T12:09:00Z', turnId: 'b' }, null), true)
  assert.equal(isNewer({ at: 'soon', turnId: 'b' }, shown), false)
  assert.equal(isNewer(undefined, shown), false)
})
