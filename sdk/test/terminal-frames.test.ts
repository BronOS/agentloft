// The TS frame decoder against the Rust encoder's bytes (the fixed-bytes tests in protocol/src/frames.rs), and
// the rule that sdk/src stays browser-safe.

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { FrameError, decodeFrame, nextChunk } from '../src/frames.ts'

describe('binary frames', () => {
  it('decodes an output frame as the Rust encoder lays it out', () => {
    // protocol/src/frames.rs: output_header_layout_is_fixed
    const bytes = new Uint8Array([0, 1, 2, 3, 4, 0x0a, 0x0b, 0x0c, 0x0d, 0x78, 0x79])
    const frame = decodeFrame(bytes.buffer)
    assert.deepEqual(frame, { kind: 'output', terminal: 0x01020304, chunk: 0x0a0b0c0d, bytes: new Uint8Array([0x78, 0x79]) })
  })

  it('decodes a snapshot frame with its size', () => {
    // protocol/src/frames.rs: snapshot_layout_is_fixed
    const bytes = new Uint8Array([1, 0, 0, 0, 5, 1, 0, 0, 0, 0x01, 0x02, 0x03, 0x04, 0x7a])
    assert.deepEqual(decodeFrame(bytes), {
      kind: 'snapshot',
      terminal: 5,
      chunk: 0x01000000,
      cols: 0x0102,
      rows: 0x0304,
      bytes: new Uint8Array([0x7a]),
    })
  })

  it('reads ids and chunks as unsigned', () => {
    const bytes = new Uint8Array([0, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xfe])
    const frame = decodeFrame(bytes)
    assert.equal(frame.terminal, 0xffffffff)
    assert.equal(frame.chunk, 0xfffffffe)
    assert.equal(frame.bytes.length, 0)
  })

  it('refuses short frames and unknown kinds', () => {
    for (let n = 0; n < 9; n++) assert.throws(() => decodeFrame(new Uint8Array(n)), FrameError)
    for (let n = 9; n < 13; n++) {
      const snapshot = new Uint8Array(n)
      snapshot[0] = 1
      assert.throws(() => decodeFrame(snapshot), FrameError, `a snapshot of ${n} bytes`)
    }
    for (const kind of [2, 0x7f, 0xff]) {
      const frame = new Uint8Array(12)
      frame[0] = kind
      assert.throws(() => decodeFrame(frame), /unknown frame kind/)
    }
  })

  it('wraps chunk numbers at 2^32', () => {
    assert.equal(nextChunk(0), 1)
    assert.equal(nextChunk(0xfffffffe), 0xffffffff)
    assert.equal(nextChunk(0xffffffff), 0)
  })
})

describe('sdk/src', () => {
  it('stays browser-safe: no node: imports, no Buffer', () => {
    const dir = join(import.meta.dirname, '..', 'src')
    for (const name of readdirSync(dir).filter((f) => f.endsWith('.ts'))) {
      const code = readFileSync(join(dir, name), 'utf8')
        .split('\n')
        .filter((line) => !line.trimStart().startsWith('//'))
        .join('\n')
      assert.doesNotMatch(code, /from ['"]node:|require\(['"]node:|\bBuffer\b/, name)
    }
  })
})
