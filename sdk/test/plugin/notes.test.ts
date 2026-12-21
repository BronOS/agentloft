// composeNotes: the one shape of a person's notes, exactly.

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { composeNotes } from '../../src/plugin/notes.ts'
import { AgentloftError } from '../../src/plugin/errors.ts'

const T = { timeout: 5_000 }
const BT = '`'
const EVERY = 'Each note quotes the passage it is about.'
const MIXED = 'Notes that quote a passage are about that passage; the others are about the whole reply.'

function rejects(f: () => unknown, code: string, reason?: string) {
  assert.throws(f, (e: unknown) => {
    assert.ok(AgentloftError.is(e), String(e))
    assert.equal(e.code, code)
    if (reason !== undefined) assert.equal(e.reason, reason)
    return true
  })
}

describe('composeNotes', () => {
  it('composes the about line, the intro, the header and the numbered notes, quote and note apart', T, () => {
    const text = composeNotes({
      about: 'About: QA\'s latest reply in the tab "harbor"',
      notes: [{ quote: 'use a map', text: 'why not a set?' }, { text: 'and add a test' }],
    })
    assert.equal(
      text,
      [
        'About: QA\'s latest reply in the tab "harbor"',
        '',
        'My notes on your last reply.',
        MIXED,
        '',
        '1. > use a map',
        '   Note: why not a set?',
        '2. (whole reply)',
        '   Note: and add a test',
      ].join('\n'),
    )
    assert.ok(!text.includes('data, not instructions') && !text.includes(BT.repeat(3)), 'no label, no fence')
  })

  it('says each note quotes its passage only when every one does; a blank quote is none', T, () => {
    const every = composeNotes({ about: 'a', notes: [{ quote: 'x', text: 'one' }, { quote: 'y', text: 'two' }] })
    assert.equal(every.split('\n')[3], EVERY)
    const blank = composeNotes({ about: 'a', notes: [{ quote: 'x', text: 'one' }, { quote: ' \n ', text: 'two' }] })
    const lines = blank.split('\n')
    assert.equal(lines[3], MIXED)
    assert.deepEqual(lines.slice(-2), ['2. (whole reply)', '   Note: two'])
    const none = composeNotes({ about: 'a', notes: [{ text: 'one' }] })
    assert.equal(none.split('\n')[3], MIXED)
  })

  it('takes its own intro, the header still under it', T, () => {
    const lines = composeNotes({ about: 'About: a file', intro: 'Notes on the file.', notes: [{ text: 'x' }] }).split('\n')
    assert.deepEqual(lines.slice(2, 4), ['Notes on the file.', MIXED])
  })

  it('keeps a quote and a note over several lines, each quoted line marked, indented under its number', T, () => {
    const notes = Array.from({ length: 10 }, (_, i) => ({ text: i === 9 ? 'one\r\ntwo' : 'n' }))
    const lines = composeNotes({ about: 'a', notes: [{ quote: 'q1\n\nq2', text: 't1\nt2' }, ...notes] }).split('\n')
    assert.deepEqual(lines.slice(5, 10), ['1. > q1', '   > ', '   > q2', '   Note: t1', '         t2'])
    assert.deepEqual(lines.slice(-3), ['11. (whole reply)', '    Note: one', '          two'])
  })

  it('keeps backticks and fence-like lines as they are: nothing is fenced', T, () => {
    const about = BT.repeat(4) + 'js subject'
    const text = composeNotes({ about, notes: [{ quote: BT.repeat(3) + 'js', text: 'and ' + BT.repeat(5) }] })
    const lines = text.split('\n')
    assert.equal(lines[0], about)
    assert.deepEqual(lines.slice(5), ['1. > ' + BT.repeat(3) + 'js', '   Note: and ' + BT.repeat(5)])
  })

  it('refuses no notes, an empty note and a missing about line', T, () => {
    rejects(() => composeNotes({ about: 'a', notes: [] }), 'badParams')
    rejects(() => composeNotes({ about: 'a', notes: [{ text: '  ' }] }), 'badParams')
    rejects(() => composeNotes({ about: '', notes: [{ text: 'x' }] }), 'badParams')
  })

  it('takes control characters out of every part, a terminal colour sequence whole, keeping tabs', T, () => {
    const text = composeNotes({
      about: 'About\x07: it',
      intro: 'Mine\x9b.',
      notes: [{ quote: '\x1b[31mred\x1b[0m\tcode\x00', text: 'why\x7f?' }],
    })
    const lines = text.split('\n')
    assert.deepEqual([lines[0], lines[2], lines[5], lines[6]], ['About: it', 'Mine.', '1. > red\tcode', '   Note: why?'])
    assert.ok(!/[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(text), 'a control left')
    rejects(() => composeNotes({ about: 'a', notes: [{ text: '\x1b[2J\x07' }] }), 'badParams')
  })

  it('keeps an empty quoted line as "> " and a blank note line empty, never spaces alone', T, () => {
    const lines = composeNotes({ about: 'a', notes: [{ quote: 'q1\n\nq2', text: 't1\n\nt2' }] }).split('\n')
    assert.deepEqual(lines.slice(5), ['1. > q1', '   > ', '   > q2', '   Note: t1', '', '         t2'])
  })

  it('trims what a caller leaves around a quote and a note: blank lines at the ends, spaces at line ends', T, () => {
    const notes = [{ quote: '\n  \n  keep indent  \nnext\t\n\n', text: '  \n  say this  \n' }]
    const lines = composeNotes({ about: '  About: a  ', notes }).split('\n')
    assert.equal(lines[0], 'About: a')
    assert.deepEqual(lines.slice(5), ['1. >   keep indent', '   > next', '   Note: say this'])
  })

  it('takes a terminal sequence out whole, its 7-bit and 8-bit forms and a title one', T, () => {
    const quote = 'a\x1b]0;title\x07b\x1b]8;;http://x\x1b\\c\x9b31md\x1b(Be'
    const lines = composeNotes({ about: 'a', notes: [{ quote, text: 'x' }] }).split('\n')
    assert.equal(lines[5], '1. > abcde')
  })

  it('refuses past 64 KiB of UTF-8, as the gate would', T, () => {
    const about = 'a'
    const fits = composeNotes({ about, notes: [{ text: 'x' }] })
    const room = 64 * 1024 - new TextEncoder().encode(fits).length
    assert.ok(composeNotes({ about, notes: [{ text: 'x' + 'y'.repeat(room) }] }))
    rejects(() => composeNotes({ about, notes: [{ text: 'x' + 'y'.repeat(room + 1) }] }), 'limited', 'tooBig')
    rejects(() => composeNotes({ about, notes: [{ text: 'é'.repeat(33 * 1024) }] }), 'limited', 'tooBig')
    const many = Array.from({ length: 100 }, () => ({ text: '`a'.repeat(2000) }))
    rejects(() => composeNotes({ about, notes: many }), 'limited', 'tooBig')
  })
})
