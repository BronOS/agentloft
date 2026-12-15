import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Latency, type Sample } from '../src/latency.ts'

const enc = new TextEncoder()
const key = (k: string) => ({ key: k, metaKey: false, timeStamp: performance.now() }) as KeyboardEvent

function typed(l: Latency, k: string, data: string) {
  l.keydown(key(k))
  l.data(data)
}

test('a key becomes a sample when its echo is parsed and rendered', () => {
  const l = new Latency(() => {})
  typed(l, 'a', 'a')
  const written = l.frame(enc.encode('a'), 7)
  assert.ok(written, 'the frame holding the echo gets a write callback')
  written()
  l.render()
  assert.equal(l.samples.length, 1)
  const s = l.samples[0]!
  assert.equal(s.key, 'a')
  assert.equal(s.chunk, 7)
  assert.ok(s.latency !== null && s.latency >= 0)
  assert.ok(s.t0 <= s.tSend && s.tSend <= s.tFrame! && s.tFrame! <= s.tParsed! && s.tParsed! <= s.t1!)
})

test('output with no key waiting is ignored (cat printing the line back after Enter)', () => {
  const l = new Latency(() => {})
  typed(l, 'Enter', '\r')
  l.frame(enc.encode('\r\n'), 1)!()
  l.render()
  assert.equal(l.frame(enc.encode('abc\r\n'), 2), undefined)
  assert.equal(l.samples.length, 1)
  assert.equal(l.samples[0]!.data, '\r')
})

test('a render before the echo is parsed does not complete the sample', () => {
  const l = new Latency(() => {})
  typed(l, 'b', 'b')
  const written = l.frame(enc.encode('b'), 1)!
  l.render()
  assert.equal(l.samples.length, 0)
  written()
  l.render()
  assert.equal(l.samples.length, 1)
})

test('a frame without the echo does not match; the next one does', () => {
  const l = new Latency(() => {})
  typed(l, 'c', 'c')
  assert.equal(l.frame(enc.encode('\x1b[?25l'), 1), undefined)
  assert.ok(l.frame(enc.encode('c'), 2))
})

test('a paste or an escape sequence is not a timed key', () => {
  const l = new Latency(() => {})
  typed(l, 'v', 'pasted text')
  typed(l, 'ArrowUp', '\x1b[A')
  assert.equal(l.frame(enc.encode('pasted text'), 1), undefined)
})

test('Cmd keys and lone modifiers are never timed', () => {
  const l = new Latency(() => {})
  l.keydown({ key: 'k', metaKey: true, timeStamp: 0 } as KeyboardEvent)
  l.keydown({ key: 'Shift', metaKey: false, timeStamp: 0 } as KeyboardEvent)
  l.data('x')
  assert.equal(l.frame(enc.encode('x'), 1), undefined)
})

test('samples are flushed after a line ends', async () => {
  let flushed: Sample[] = []
  const l = new Latency((s) => (flushed = [...s]))
  typed(l, 'Enter', '\r')
  l.frame(enc.encode('\r\n'), 1)!()
  l.render()
  await new Promise((r) => setTimeout(r, 50))
  assert.equal(flushed.length, 1)
})
