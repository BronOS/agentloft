// Groups, the search, and pages of rows.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { finds, groupOf, pageOf, ROWS, wanted } from '../backend/search.js'
import { item } from './rig.mjs'

test('the search looks in each text of an item, in any case and any form of the letters', () => {
  const it = item('x', { title: 'Webhook retries', preview: 'Оплата не прошла', from: { name: 'Mira Ｎovak', address: 'mira@harbor.example' }, place: 'harbor-api', labels: ['Work/Clients'] })
  for (const q of ['webhook R', '  RETRIES ', 'оплата', 'novak', '@harbor', 'harbor-api', 'clients', '', '  ', null, 7]) assert.ok(finds(it, wanted(q)), String(q))
  // Not across two texts, and an id is no text.
  for (const q of ['retries оплата', 'x.1', '.*', 'zzz']) assert.ok(!finds(it, wanted(q)), q)
  assert.ok(finds({ ...it, title: 'Other' }, wanted('other')), 'a changed item is looked at anew')
})

test('a read item is read, put off or not; one without a read state is not hidden', () => {
  assert.deepEqual([[true, {}], [true], [false, {}], [false], [null], [null, {}]].map(([read, s]) => groupOf({ read }, s)), ['read', 'read', 'snoozed', 'unread', 'unread', 'snoozed'])
})

test('pages are the newest first, and what comes or goes in between neither repeats nor skips a row', () => {
  const at = (n) => new Date(Date.UTC(2026, 11, 28, 0, Math.floor(n / 3))).toISOString()
  let rows = Array.from({ length: 250 }, (_, n) => ({ ...item(`i${n}`, { time: at(n) }), source: n % 2 ? 'a' : 'b' }))
  const first = pageOf(rows)
  const seen = [...first.rows]
  // The row that the page ended with is gone, and a newer one is there.
  rows = [{ ...item('new', { time: at(999) }), source: 'a' }, ...rows.filter((r) => r !== first.rows.at(-1))]
  for (let page = first; page.next;) seen.push(...(page = pageOf(rows, page.next)).rows)
  assert.deepEqual([first.rows.length, seen.length, new Set(seen.map((r) => r.id)).size], [ROWS, 250, 250])
  assert.ok(seen.every((r, i) => !i || r.time <= seen[i - 1].time))
  for (const after of ['', 7, null]) assert.equal(pageOf(rows, after).rows[0].id, 'new')
})
