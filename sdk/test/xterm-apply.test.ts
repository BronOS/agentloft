import { test } from 'node:test'
import assert from 'node:assert/strict'
import headless from '@xterm/headless'
import { applyResize, applySnapshot, type Writable } from '../src/xterm/apply.ts'

const { Terminal } = headless
const enc = new TextEncoder()
const flushed = (term: InstanceType<typeof Terminal>) => new Promise<void>((r) => term.write('', r))
const line = (term: InstanceType<typeof Terminal>, y: number) => term.buffer.active.getLine(y)?.translateToString(true)

test('a snapshot lands on a fresh terminal even when earlier output is not parsed yet', async () => {
  const term = new Terminal({ cols: 20, rows: 4, allowProposedApi: true })
  // Output still queued when the snapshot frame arrives: the alternate screen and the line-drawing charset.
  term.write(enc.encode('\x1b[?1049h\x1b(0qqq'))
  applySnapshot(term as unknown as Writable, 30, 5, enc.encode('hello q'))
  await flushed(term)
  assert.equal(term.buffer.active.type, 'normal', 'the snapshot is drawn on the normal screen')
  assert.equal(line(term, 0), 'hello q', 'in the default charset')
  assert.deepEqual([term.cols, term.rows], [30, 5])
})

test('a resize waits for output already written, which is parsed at the old size', async () => {
  const term = new Terminal({ cols: 10, rows: 3, allowProposedApi: true })
  term.write(enc.encode('0123456789ab'))
  applyResize(term as unknown as Writable, 20, 3)
  await flushed(term)
  // Parsed at 10 columns the text wraps after 9; parsed after the resize it would sit on one line.
  assert.equal(line(term, 0), '0123456789')
  assert.deepEqual([term.cols, term.rows], [20, 3])
})

// A frame can end inside an escape sequence (output is cut at any byte). xterm.js's reset() leaves the parser in that
// sequence, so without a cancel the snapshot's first bytes would be read as its rest.
for (const [name, tail] of [
  ['an OSC (a title)', '\x1b]0;title'],
  ['a CSI', '\x1b['],
  ['a bare ESC', '\x1b'],
  ['a DCS', '\x1bP1$q'],
  ['plain text', 'abc'],
] as const) {
  test(`a snapshot after output cut inside ${name} draws its first character`, async () => {
    const term = new Terminal({ cols: 20, rows: 4, allowProposedApi: true })
    const titles: string[] = []
    term.onTitleChange((t) => titles.push(t))
    term.write(enc.encode(tail))
    applySnapshot(term as unknown as Writable, 20, 4, enc.encode('hello'))
    await flushed(term)
    assert.equal(line(term, 0), 'hello')
    assert.deepEqual(titles, [], 'the cut title is not set either')
  })
}

test("a snapshot starts from the person's cursor blink; a program's own ?12 in it wins", async () => {
  const term = new Terminal({ cols: 20, rows: 4, allowProposedApi: true, cursorBlink: true })
  // An earlier run turned blinking off, and a reset keeps the option.
  term.write(enc.encode('\x1b[?12l'))
  applySnapshot(term as unknown as Writable, 20, 4, enc.encode('hello'), true)
  await flushed(term)
  assert.equal(term.options.cursorBlink, true, 'a snapshot without ?12 leaves the setting on')
  applySnapshot(term as unknown as Writable, 20, 4, enc.encode('\x1b[?12lhello'), true)
  await flushed(term)
  assert.equal(term.options.cursorBlink, false, "the program's own ?12l")
  applySnapshot(term as unknown as Writable, 20, 4, enc.encode('hello'), false)
  await flushed(term)
  assert.equal(term.options.cursorBlink, false, 'a setting that is off stays off')
})
