// Times of replies read as the system writes them: to the minute, and to the second when two share a minute.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { clock } from '../view/clock.js'

const SECONDS = /\d:\d\d:\d\d/

test('alone in its minute, a time reads to the minute', { timeout: 2000 }, () => {
  assert.doesNotMatch(clock('2026-12-20T12:00:10Z'), SECONDS)
  assert.doesNotMatch(clock('2026-12-20T12:00:10Z', ['2026-12-20T12:09:00Z', undefined]), SECONDS)
  // The same reply named again is not another one.
  assert.doesNotMatch(clock('2026-12-20T12:00:10Z', ['2026-12-20T12:00:10Z']), SECONDS)
})

test('with another reply in the same minute, both read to the second', { timeout: 2000 }, () => {
  const a = clock('2026-12-20T12:00:10Z', ['2026-12-20T12:00:40Z'])
  const b = clock('2026-12-20T12:00:40Z', ['2026-12-20T12:00:10Z'])
  assert.match(a, SECONDS)
  assert.match(b, SECONDS)
  assert.notEqual(a, b)
})
