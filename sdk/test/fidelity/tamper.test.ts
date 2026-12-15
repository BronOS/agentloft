// The harness catches a bad snapshot: one with its colours, its scrollback, its unfinished sequence, its underline
// styles, its cursor style or its G2 and G3 charsets taken out fails, while the same snapshot untouched passes. So does
// one that drops the normal screen behind the alternate one.

import { after, before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { buildTools, encodeFixture, fixturesDir, runFixture } from './harness.ts'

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

describe('tampered snapshots fail the harness: state the public API does not show', () => {
  let dir = ''
  let path = ''
  let cut = 0
  before(() => {
    buildTools()
    dir = mkdtempSync(join(tmpdir(), 'fidelity-tamper-'))
    path = join(dir, 'state.rec')
    // A curly underline in colour 9 and a double one, a steady bar cursor, and DEC line drawing in G2 and G3.
    const state = '\x1b[4:3;58:5:9mcurly\x1b[0m \x1b[4:2mdouble\x1b[0m\r\n\x1b[6 q\x1b*0\x1b+0plain'
    const chunks = [enc(state), enc(' more\r\n')]
    cut = chunks[0]!.length
    writeFileSync(path, encodeFixture({ cols: 40, rows: 24, argv: ['synthetic'], note: 'tamper test' }, chunks))
  }, { timeout: 600_000 })
  after(() => rmSync(dir, { recursive: true, force: true }))

  const run = (tamper?: (bytes: Uint8Array) => Uint8Array) =>
    runFixture(path, 'alacritty', { cuts: [cut], ...(tamper ? { tamper } : {}) })
  const without = (pattern: RegExp, by = '') => async () => {
    const result = await run((b) => {
      const text = dec(b)
      assert.match(text, pattern, 'the snapshot has what is taken out')
      return enc(text.replace(pattern, by))
    })
    assert.ok(result.failures.length > 0)
  }

  it('passes untouched', { timeout: 120_000 }, async () => {
    const result = await run()
    assert.equal(result.failures.length, 0, JSON.stringify(result.failures))
  })
  it('fails without the underline styles', { timeout: 120_000 }, without(/4:[23]/g, '4'))
  it('fails without the underline colour', { timeout: 120_000 }, without(/;58;5;9/g))
  it('fails without the cursor style', { timeout: 120_000 }, without(/\x1b\[6 q/g))
  it('fails without G2 and G3', { timeout: 120_000 }, without(/\x1b[*+]0/g))
})

describe('tampered snapshots fail the harness: the normal screen behind the alternate one', () => {
  before(buildTools, { timeout: 600_000 })

  it('fails on alt.rec when the text before the switch to the alternate screen is dropped', { timeout: 300_000 }, async () => {
    let tampered = 0
    const result = await runFixture(join(fixturesDir, 'alt.rec'), 'alacritty', {
      tamper: (bytes) => {
        const text = new TextDecoder('latin1').decode(bytes)
        const at = text.search(/\x1b\[\?(1049|1047|47)h/)
        if (at < 0) return bytes
        tampered++
        // Keep the sequences before the switch (modes, pen, cursor), drop the text they draw.
        const kept = text.slice(0, at).replace(/\x1b(\[[0-?]*[ -/]*[@-~]|[^[])|[^\x1b]+/g, (m) => (m[0] === '\x1b' ? m : ''))
        return Uint8Array.from(kept + text.slice(at), (c) => c.charCodeAt(0))
      },
    })
    assert.ok(tampered >= 10, `${tampered} snapshots were on the alternate screen`)
    assert.ok(result.failures.length >= tampered / 2, `${result.failures.length} of ${tampered} tampered cuts failed`)
  })
})
