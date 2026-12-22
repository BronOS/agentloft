// Times of replies read as the system writes them: to the minute, and to the second when two share a minute.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { clock, here } from '../view/clock.js'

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

test('in the page’s own locale, zone and hour cycle, wherever it is formatted', { timeout: 2000 }, () => {
  const de = { locale: 'de-DE', timeZone: 'Europe/Berlin', hourCycle: 'h23' }
  assert.equal(clock('2026-12-20T15:04:10Z', [], de), '16:04')
  assert.equal(clock('2026-12-20T15:04:10Z', ['2026-12-20T15:04:40Z'], de), '16:04:10')
  assert.equal(clock('2026-12-20T15:04:10Z', [], { locale: 'en-US', timeZone: 'UTC', hourCycle: 'h12' }), '3:04 PM')
  // A page's word that a clock cannot take is passed over, not thrown.
  assert.match(clock('2026-12-20T15:04:10Z', [], { locale: 'not a locale', timeZone: 'Nowhere/None', hourCycle: 'h99' }), /\d:04/)
})

test('a page’s clock: its locale, zone and hour cycle as the browser resolves them', { timeout: 2000 }, () => {
  const w = here()
  assert.equal(typeof w.locale, 'string')
  assert.equal(typeof w.timeZone, 'string')
  assert.equal(clock('2026-12-20T15:04:10Z', [], w), clock('2026-12-20T15:04:10Z'))
})
