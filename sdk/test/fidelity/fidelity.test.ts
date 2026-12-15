// The fidelity harness's pass or fail: the daemon grid's snapshots, redrawn by xterm.js, match the live stream on every committed
// fixture, at every chunk boundary and 200 seeded random offsets (inside escapes and UTF-8 characters included).
// FIDELITY_GRIDS (comma-separated) picks the grids to run, alacritty by default; FIDELITY_REPORT=1 prints the numbers.
// Fixtures named `resize-*` (no grid reflows on a resize as xterm.js does) and `known-*` (what the grids are known
// to lose) are reported, not gating.

import { before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'

import { buildTools, fixturesDir, runFixture, type Result } from './harness.ts'

const grids = (process.env['FIDELITY_GRIDS'] ?? 'alacritty').split(',')
const fixtures = readdirSync(fixturesDir)
  .filter((f) => f.endsWith('.rec'))
  .sort()

/**
 * Known gaps, ruled acceptable: these cuts may fail, and only on these lines of the diff. In xterm.js a line keeps
 * "continues the line above" when the program overwrites the last column of the line before it; alacritty keeps that
 * flag on that last cell, so the overwrite clears it. Nothing on screen shows it (reflow on a resize and copying do).
 * REP (`CSI n b`) repeats the character printed before it; a cut between the two makes the snapshot print that
 * character again last, which xterm.js then repeats, where the live terminal (a new write) repeats nothing.
 */
const knownGaps: Record<string, { cuts: number[]; diff: RegExp }> = {
  'less.rec': { cuts: [3487], diff: /^alternate line \d+ wrapped: true != false$/ },
  'edges.rec': { cuts: [1568], diff: /^normal cell 31,1 \(line "x+y/ },
}

function unexpected(r: Result): Result['failures'] {
  const gap = r.grid === 'alacritty' ? knownGaps[r.fixture] : undefined
  return r.failures.filter((f) => !gap || !gap.cuts.includes(f.cut) || !f.diffs.every((d) => gap.diff.test(d)))
}

function summary(r: Result): string {
  const lines = r.failures.slice(0, 5).map((f) => `  cut ${f.cut} ${f.phase}:\n    ${f.diffs.join('\n    ')}`)
  return `${r.fixture} on ${r.grid}: ${r.passed}/${r.cuts} cut points passed\n${lines.join('\n')}`
}

describe('terminal fidelity', () => {
  before(buildTools, { timeout: 600_000 })
  for (const grid of grids) {
    for (const name of fixtures) {
      it(`${name} on ${grid}`, { timeout: 600_000 }, async () => {
        const result = await runFixture(join(fixturesDir, name), grid)
        if (process.env['FIDELITY_REPORT']) console.log(summary(result))
        const gating = !name.startsWith('resize-') && !name.startsWith('known-')
        if (gating) assert.equal(unexpected(result).length, 0, summary(result))
      })
    }
  }
})
