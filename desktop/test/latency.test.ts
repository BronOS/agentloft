import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Latency, type Sample } from '../src/latency.ts'

const enc = new TextEncoder()
const key = (k: string) => ({ key: k, metaKey: false, isComposing: false, timeStamp: performance.now() }) as KeyboardEvent
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** A key typed as xterm.js does it: the data comes within the keydown's dispatch. */
function typed(l: Latency, k: string, data: string) {
  l.keydown(key(k))
  l.data(data)
}

function echo(l: Latency, text: string, chunk: number) {
  const written = l.frame(enc.encode(text), chunk)
  written?.()
  l.render()
  return written !== undefined
}

test('a key becomes a sample when its echo is parsed and rendered', () => {
  const l = new Latency(() => {})
  typed(l, 'a', 'a')
  const written = l.frame(enc.encode('a'), 7)
  assert.ok(written, 'the frame holding the echo gets a write callback')
  written()
  l.render()
  l.stop()
  assert.equal(l.samples.length, 1)
  const s = l.samples[0]!
  assert.equal(s.key, 'a')
  assert.equal(s.chunk, 7)
  assert.equal(s.missed, null)
  assert.ok(s.latency !== null && s.latency >= 0)
  assert.ok(s.t0 <= s.tSend! && s.tSend! <= s.tFrame! && s.tFrame! <= s.tParsed! && s.tParsed! <= s.t1!)
})

test('output with no key waiting is ignored (cat printing the line back after Enter)', () => {
  const l = new Latency(() => {})
  typed(l, 'Enter', '\r')
  echo(l, '\r\n', 1)
  assert.equal(l.frame(enc.encode('abc\r\n'), 2), undefined)
  l.stop()
  assert.deepEqual(l.samples.map((s) => s.data), ['\r'])
})

test('a render before the echo is parsed does not complete the sample', () => {
  const l = new Latency(() => {})
  typed(l, 'b', 'b')
  const written = l.frame(enc.encode('b'), 1)!
  l.render()
  assert.equal(l.samples.length, 0)
  written()
  l.render()
  l.stop()
  assert.equal(l.samples.length, 1)
})

test('one lost echo does not hold the keys after it', () => {
  const l = new Latency(() => {}, { timeoutMs: 10_000 })
  typed(l, 'a', 'a') // its echo is lost (say, inside a resync's snapshot)
  typed(l, 'b', 'b')
  assert.ok(echo(l, 'b', 1), "b's echo matches although a's never came")
  l.stop()
  assert.deepEqual(l.samples.map((s) => [s.key, s.missed]), [['b', null]])
})

test('a key whose echo never comes is written as missed, with no frame arriving', async () => {
  let flushed: Sample[] = []
  const l = new Latency((s) => (flushed = [...s]), { timeoutMs: 30 })
  typed(l, 'a', 'a')
  await sleep(80)
  assert.deepEqual(l.samples.map((s) => [s.key, s.missed, s.latency]), [['a', 'no-echo', null]])
  await sleep(1600) // the file is written when typing pauses
  l.stop()
  assert.equal(flushed.length, 1)
})

test('an echo later than the timeout is a missed key, not a latency', async () => {
  const l = new Latency(() => {}, { timeoutMs: 30 })
  typed(l, 'a', 'a')
  await sleep(80)
  assert.equal(echo(l, 'a', 1), false, 'the late echo matches nothing')
  l.stop()
  assert.deepEqual(l.samples.map((s) => s.missed), ['no-echo'])
})

test('a keydown that never produced data is written as missed', async () => {
  const l = new Latency(() => {}, { timeoutMs: 30 })
  l.keydown(key('q'))
  await sleep(80)
  l.stop()
  assert.deepEqual(l.samples.map((s) => [s.key, s.data, s.missed]), [['q', null, 'no-data']])
})

test('a rendered-never echo is written as missed', async () => {
  const l = new Latency(() => {}, { timeoutMs: 30 })
  typed(l, 'a', 'a')
  l.frame(enc.encode('a'), 1)!()
  await sleep(80)
  l.stop()
  assert.deepEqual(l.samples.map((s) => s.missed), ['no-render'])
})

test('a paste, an arrow key and a mouse report are not timed, and leave the waiting keys alone', () => {
  const l = new Latency(() => {}, { timeoutMs: 10_000 })
  typed(l, 'x', 'x')
  typed(l, 'v', 'PASTED')
  typed(l, 'ArrowUp', '\x1b[A')
  l.data('\x1b[<0;5;3M') // a mouse report: no keydown produced it
  assert.equal(l.frame(enc.encode('PASTED'), 1), undefined)
  assert.ok(echo(l, 'x', 2))
  l.stop()
  assert.deepEqual(l.samples.map((s) => s.key), ['x'])
})

test('a dead key then a letter: the composed character is timed from the letter', () => {
  const l = new Latency(() => {}, { timeoutMs: 10_000 })
  l.keydown(key('Dead')) // Option+e: no sample
  l.keydown(key('e'))
  return Promise.resolve().then(() => {
    l.data('é') // the composition commits after the keydown's dispatch
    assert.ok(echo(l, 'é', 1))
    l.stop()
    assert.deepEqual(l.samples.map((s) => [s.key, s.data]), [['e', 'é']])
  })
})

test('Cmd keys and lone modifiers are never timed', () => {
  const l = new Latency(() => {})
  l.keydown({ key: 'k', metaKey: true, timeStamp: 0 } as KeyboardEvent)
  l.keydown({ key: 'Shift', metaKey: false, timeStamp: 0 } as KeyboardEvent)
  l.data('x')
  assert.equal(l.frame(enc.encode('x'), 1), undefined)
  l.stop()
  assert.equal(l.samples.length, 0)
})

test('samples are flushed after a line ends', async () => {
  let flushed: Sample[] = []
  const l = new Latency((s) => (flushed = [...s]))
  typed(l, 'Enter', '\r')
  echo(l, '\r\n', 1)
  await sleep(50)
  l.stop()
  assert.equal(flushed.length, 1)
})

test("a lost echo is not matched against cat's copy of the line, in the same frame or the next", () => {
  for (const split of [false, true]) {
    const l = new Latency(() => {}, { timeoutMs: 10_000 })
    typed(l, 'a', 'a')
    typed(l, 'b', 'b') // its echo is lost
    typed(l, 'Enter', '\r')
    assert.ok(echo(l, 'a', 1))
    if (split) {
      assert.ok(echo(l, '\r\n', 2))
      assert.equal(l.frame(enc.encode('ab\r\n'), 3), undefined, "cat's copy matches nothing")
    } else {
      assert.ok(echo(l, '\r\nab\r\n', 2))
    }
    typed(l, 'b', 'b') // the next line's b matches its own echo, not the copy
    assert.ok(echo(l, 'b', 4))
    l.stop()
    assert.deepEqual(
      l.samples.map((s) => [s.key, s.missed, s.chunk]),
      [['a', null, 1], ['b', 'no-echo', null], ['Enter', null, 2], ['b', null, 4]],
      split ? 'copy in the next frame' : 'copy in the same frame',
    )
  }
})
