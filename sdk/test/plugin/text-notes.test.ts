// The text of a page as the person's notes are on it: read as it is drawn, a selection as a passage of it, and a note's
// words found again when the page draws something else.

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { anchor, passage, readText, type Piece } from '../../view/src/notes.ts'

/** Pieces one after another: `\n` before one begins a line, `~` hides it. */
function text(...parts: string[]): Piece[] {
  let base = 0
  return parts.map((p) => {
    const text = p.replace(/^\|?~?/, '')
    const piece: Piece = { text, base, newLine: p.startsWith('|'), shown: !p.replace('|', '').startsWith('~'), keeps: 'none' }
    base += text.length
    return piece
  })
}

describe('the text of a page', () => {
  it('is_read_as_it_is_drawn', () => {
    const t = readText(text('|\n  Dear  ', '\tteam,', '|  the deploy\n is off ', '|~old mail', '|Regards'))
    assert.equal(t.text, 'Dear team,\nthe deploy is off\nRegards')
    assert.equal(t.raw.length, t.text.length)
    const pre: Piece = { text: 'a  b\n c', base: 0, newLine: true, shown: true, keeps: 'all' }
    assert.equal(readText([pre]).text, 'a  b\n c')
    assert.equal(readText([{ ...pre, keeps: 'lines' }]).text, 'a b\nc')
  })

  it('a_selection_is_a_quote_and_its_place_without_the_spaces_around_it', () => {
    const all = text('|One two', '|  three  four', '|end')
    const t = readText(all)
    // From before "two" to after "three" and its spaces.
    const p = passage(t, 3, 7 + 9)
    assert.deepEqual(p, { start: 4, end: 14, quote: 'two\nthree' })
    assert.equal(passage(t, 7, 9), null, 'spaces alone are none')
    assert.equal(passage(t, 5, 5), null)
    const whole = passage(t, 0, 10_000)
    assert.equal(whole?.quote, 'One two\nthree four\nend')
  })

  it('a_long_quote_is_cut_between_two_characters', () => {
    const p = passage(readText(text(`x${'\u{1f4e7}'.repeat(3000)}`)), 0, 9000)
    assert.equal(p?.quote.length, 3999)
    assert.ok(p?.quote.isWellFormed())
    assert.equal(p?.end, 6001, 'its place is all of it')
    const again = anchor(readText(text('|Hello', `|x${'\u{1f4e7}'.repeat(3000)}`)), p!)
    assert.deepEqual([again?.start, again?.end], [5, 6006], 'and it stays as long')
  })

  it('a_note_s_words_are_found_where_they_are_now', () => {
    const was = passage(readText(text('|a deploy', '|b deploy')), 10, 16)!
    assert.deepEqual(was, { start: 10, end: 16, quote: 'deploy' })
    const at = (...parts: string[]) => anchor(readText(text(...parts)), was)?.start
    assert.equal(at('|a deploy', '|b deploy'), 10, 'at its place')
    assert.equal(at('|a deploy', '|new b deploy'), 14, 'else the nearest of the same words')
    assert.equal(at('|a delay', '|b delay'), undefined)
    assert.equal(anchor(readText(text('|x')), { start: 0, end: 0, quote: '' }), null)
  })

  it('a_part_that_folds_away_changes_no_place', () => {
    const open = text('|first mail', '|second mail')
    const n = passage(readText(open), 10, 16)!
    assert.equal(n.quote, 'second')
    const folded = text('|~first mail', '|second mail')
    assert.deepEqual(anchor(readText(folded), n), n)
    const away = text('|first mail', '|~second mail')
    assert.equal(anchor(readText(away), n), null, 'not in sight')
    assert.deepEqual(anchor(readText(away, true), n), n, 'and still there')
  })
})
