// Where the page marks each noted passage in the drawn reply, and the quote it takes from a selection.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { counter, flatLength, placeMarks, quoteOf } from '../view/marks.js'

const cut = (texts, byNode) =>
  [...byNode].flatMap(([k, segs]) => segs.map((s) => [s.note, texts[k].slice(s.from, s.to), s.last]))

test('a quote is found in one text node, its first match', { timeout: 2000 }, () => {
  const texts = ['A failed delivery is retried. A failed delivery is retried.']
  const { found, byNode } = placeMarks(texts, ['is retried'])
  assert.deepEqual(found, [true])
  assert.deepEqual([...byNode], [[0, [{ note: 0, from: 18, to: 28, last: true }]]])
})

test('a quote across elements and blocks is cut into one segment a text node, the number on the last', { timeout: 2000 }, () => {
  // "with **exponential** backoff" then a new paragraph: the selection put a newline between the blocks.
  const texts = ['with ', 'exponential', ' backoff.', 'Dead letters']
  const { byNode } = placeMarks(texts, ['exponential backoff.\nDead'])
  assert.deepEqual(cut(texts, byNode), [
    [0, 'exponential', false],
    [0, ' backoff.', false],
    [0, 'Dead', true],
  ])
})

test('spaces do not matter, a quote not found is not marked, an empty one neither', { timeout: 2000 }, () => {
  const texts = ['keeps  failed\n jobs for 7 days']
  const { found, byNode } = placeMarks(texts, ['keeps failed jobs', 'not there', undefined, '  '])
  assert.deepEqual(found, [true, false, false, false])
  assert.deepEqual(cut(texts, byNode), [[0, 'keeps  failed\n jobs', true]])
})

test('a quote that overlaps an earlier mark takes its next match, or none', { timeout: 2000 }, () => {
  const texts = ['one two one two']
  const { found, byNode } = placeMarks(texts, ['one two', 'two one', 'one'])
  assert.deepEqual(found, [true, false, true])
  assert.deepEqual(cut(texts, byNode), [[0, 'one two', true], [2, 'one', true]])
  // In each node the segments come in order.
  assert.deepEqual(byNode.get(0).map((s) => s.from), [0, 8])
})

test('the quote of a selection: its blocks apart by a space, spaces collapsed', { timeout: 2000 }, () => {
  const p1 = {}
  const p2 = {}
  assert.equal(quoteOf([{ text: ' with ', block: p1 }, { text: 'exponential', block: p1 }, { text: ' backoff.', block: p1 }, { text: 'Dead ', block: p2 }]), 'with exponential backoff. Dead')
  assert.equal(quoteOf([]), '')
})

test('the counter shows near the cap only', { timeout: 2000 }, () => {
  assert.equal(counter(10), '')
  assert.equal(counter(3599), '')
  assert.equal(counter(3600), '3,600 / 4,000')
  assert.equal(counter(4000), '4,000 / 4,000')
})

test('a quote over the spaces the selection collapses is marked: em space, ideographic space, zero-width no-break', { timeout: 2000 }, () => {
  for (const space of ['\u2003', '\u3000', '\ufeff', '\u2028']) {
    const texts = [`keeps${space}failed jobs`]
    const quote = quoteOf([{ text: texts[0], block: {} }])
    assert.equal(quote, 'keeps failed jobs', JSON.stringify(space))
    const { found, byNode } = placeMarks(texts, [quote])
    assert.deepEqual(found, [true], JSON.stringify(space))
    assert.deepEqual(cut(texts, byNode), [[0, texts[0], true]], JSON.stringify(space))
  }
})

test('a quote keeps no control character, and is still marked over one in the reply', { timeout: 2000 }, () => {
  // The send gate refuses a text with ESC, DEL, a C1 or a C0 other than tab, newline and CR in it.
  const texts = ['ring \u0007the\u001b[1m bell\u007f and \u009bstop']
  const quote = quoteOf([{ text: texts[0], block: {} }])
  assert.equal(quote, 'ring the[1m bell and stop')
  assert.ok(![...quote].some((c) => /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/.test(c)), JSON.stringify(quote))
  const { found, byNode } = placeMarks(texts, [quote])
  assert.deepEqual(found, [true])
  assert.deepEqual(cut(texts, byNode), [[0, texts[0], true]])
})

test('a mark goes where its passage was selected, not on the quote’s first match', { timeout: 2000 }, () => {
  const texts = ['A failed delivery is retried. ', 'A failed delivery is retried.']
  // The person selected "is retried" in the second sentence: where it starts, spaces not counted.
  const pos = flatLength(texts[0]) + flatLength(texts[1].slice(0, 18))
  const { found, byNode } = placeMarks(texts, ['is retried'], [pos])
  assert.deepEqual(found, [true])
  assert.deepEqual([...byNode], [[1, [{ note: 0, from: 18, to: 28, last: true }]]])
})

test('a mark falls back to the first free match when its place no longer fits, and a placed one goes first', { timeout: 2000 }, () => {
  const texts = ['one two one two']
  // Not the quote at that place: the first match.
  assert.deepEqual(cut(texts, placeMarks(texts, ['one two'], [3]).byNode), [[0, 'one two', true]])
  assert.deepEqual(cut(texts, placeMarks(texts, ['one two'], [99]).byNode), [[0, 'one two', true]])
  // The second note was selected at the start: it keeps it, and the first, with no place, takes the next match.
  const { found, byNode } = placeMarks(texts, ['one', 'one two'], [undefined, 0])
  assert.deepEqual(found, [true, true])
  assert.deepEqual(byNode.get(0).map((s) => [s.note, s.from, s.to]), [[1, 0, 7], [0, 8, 11]])
})
