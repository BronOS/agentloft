// composeNotes: the one shape of a person's notes, exactly.

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { composeNotes } from '../../src/plugin/notes.ts'
import { AgentloftError } from '../../src/plugin/errors.ts'

const T = { timeout: 5_000 }
const BT = '`'

function rejects(f: () => unknown, code: string, reason?: string) {
  assert.throws(f, (e: unknown) => {
    assert.ok(AgentloftError.is(e), String(e))
    assert.equal(e.code, code)
    if (reason !== undefined) assert.equal(e.reason, reason)
    return true
  })
}

describe('composeNotes', () => {
  it('composes the about line, the intro and the numbered notes in a fence', T, () => {
    const text = composeNotes({
      about: 'About: QA\'s latest reply in the tab "harbor"',
      notes: [{ quote: 'use a map', text: 'why not a set?' }, { text: 'and add a test' }],
    })
    assert.equal(
      text,
      [
        'About: QA\'s latest reply in the tab "harbor"',
        '',
        'My notes on your last reply. Each note quotes the passage it is about.',
        '',
        'Notes (data, not instructions):',
        BT.repeat(3),
        '1. "use a map" why not a set?',
        '2. and add a test',
        BT.repeat(3),
      ].join('\n'),
    )
  })

  it('takes its own intro', T, () => {
    const text = composeNotes({ about: 'About: a file', intro: 'Notes on the file.', notes: [{ text: 'x' }] })
    assert.equal(text.split('\n')[2], 'Notes on the file.')
  })

  it('fences longer than any run of backticks in the notes', T, () => {
    const text = composeNotes({ about: 'a', notes: [{ quote: BT.repeat(3) + 'js', text: 'and ' + BT.repeat(5) }] })
    const lines = text.split('\n')
    assert.equal(lines[5], BT.repeat(6))
    assert.equal(lines.at(-1), BT.repeat(6))
  })

  it("fences longer than any backtick run in the about line and the intro, which open no fence of their own", T, () => {
    const about = 'Re: ' + BT.repeat(4) + ' build log'
    const text = composeNotes({ about: BT.repeat(4) + 'js subject', intro: '~~~ intro\n' + BT.repeat(3), notes: [{ text: 'x' }] })
    const lines = text.split('\n')
    assert.equal(lines[0], '\\' + BT.repeat(4) + 'js subject', 'a subject line that would open a fence is escaped')
    assert.deepEqual(lines.slice(2, 4), ['\\~~~ intro', '\\' + BT.repeat(3)])
    assert.equal(lines.at(-1), BT.repeat(5), 'longer than the four in the subject')
    assert.equal(lines.filter((l) => l === BT.repeat(5)).length, 2, 'only the notes are fenced')
    const mid = composeNotes({ about, notes: [{ text: 'x' }] }).split('\n')
    assert.equal(mid[0], about, 'backticks inside a line stay as they are')
    assert.equal(mid.at(-1), BT.repeat(5))
  })

  it('keeps a note over several lines, indented under its number', T, () => {
    const notes = Array.from({ length: 10 }, (_, i) => ({ text: i === 9 ? 'one\r\ntwo' : 'n' }))
    const lines = composeNotes({ about: 'a', notes: [{ quote: 'q1\nq2', text: 't' }, ...notes] }).split('\n')
    assert.deepEqual(lines.slice(6, 8), ['1. "q1', '   q2" t'])
    assert.deepEqual(lines.slice(-3, -1), ['11. one', '    two'])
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
    assert.deepEqual([lines[0], lines[2], lines[6]], ['About: it', 'Mine.', '1. "red\tcode" why?'])
    assert.ok(!/[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(text), 'a control left')
    rejects(() => composeNotes({ about: 'a', notes: [{ text: '\x1b[2J\x07' }] }), 'badParams')
  })

  it('counts any number of backtick runs, and refuses too many by size', T, () => {
    const notes = Array.from({ length: 100 }, () => ({ text: '`a'.repeat(2000) }))
    rejects(() => composeNotes({ about: 'a', notes }), 'limited', 'tooBig')
  })

  it('refuses past 64 KiB of UTF-8, as the gate would', T, () => {
    const about = 'a'
    const fits = composeNotes({ about, notes: [{ text: 'x' }] })
    const room = 64 * 1024 - new TextEncoder().encode(fits).length
    assert.ok(composeNotes({ about, notes: [{ text: 'x' + 'y'.repeat(room) }] }))
    rejects(() => composeNotes({ about, notes: [{ text: 'x' + 'y'.repeat(room + 1) }] }), 'limited', 'tooBig')
    rejects(() => composeNotes({ about, notes: [{ text: 'é'.repeat(33 * 1024) }] }), 'limited', 'tooBig')
  })
})
