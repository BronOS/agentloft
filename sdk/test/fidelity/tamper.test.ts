// The harness catches a bad snapshot: one with its colours, its scrollback or its unfinished sequence taken out
// fails, while the same snapshot untouched passes.

import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { buildTools, encodeFixture, runFixture } from './harness.ts'

const enc = (s: string) => new TextEncoder().encode(s)
const dec = (b: Uint8Array) => new TextDecoder().decode(b)

describe('tampered snapshots fail the harness', () => {
  let dir = ''
  let path = ''
  let cut = 0
  before(() => {
    buildTools()
    dir = mkdtempSync(join(tmpdir(), 'fidelity-tamper-'))
    path = join(dir, 'tamper.rec')
    // 40 coloured lines on a 24-row screen (16 go to the scrollback), then a colour sequence cut in two.
    const lines = Array.from({ length: 40 }, (_, i) => `\x1b[3${(i % 7) + 1}mline ${i}\x1b[0m\r\n`).join('')
    const chunks = [enc(lines), enc('\x1b[3'), enc('2mthe tail\r\n')]
    cut = chunks[0]!.length + chunks[1]!.length
    writeFileSync(path, encodeFixture({ cols: 40, rows: 24, argv: ['synthetic'], note: 'tamper test' }, chunks))
  }, { timeout: 600_000 })
  after(() => rmSync(dir, { recursive: true, force: true }))

  const run = (tamper?: (bytes: Uint8Array) => Uint8Array) =>
    runFixture(path, 'alacritty', { cuts: [cut], ...(tamper ? { tamper } : {}) })

  it('passes untouched', { timeout: 120_000 }, async () => {
    const result = await run()
    assert.equal(result.failures.length, 0, JSON.stringify(result.failures))
  })
  it('fails without the colours', { timeout: 120_000 }, async () => {
    const result = await run((b) => enc(dec(b).replace(/\x1b\[[0-9;:]*m/g, '')))
    assert.ok(result.failures.length > 0)
  })
  it('fails without the scrollback', { timeout: 120_000 }, async () => {
    // The snapshot starts with the scrollback's lines: drop the first.
    const result = await run((b) => enc(dec(b).slice(dec(b).indexOf('\r\n') + 2)))
    assert.ok(result.failures.length > 0)
  })
  it('fails without the unfinished sequence', { timeout: 120_000 }, async () => {
    const result = await run((b) => {
      const text = dec(b)
      assert.ok(text.endsWith('\x1b[3'), 'the snapshot ends with the cut sequence')
      return enc(text.slice(0, -3))
    })
    assert.ok(result.failures.some((f) => f.phase === 'at the end'))
  })
})
