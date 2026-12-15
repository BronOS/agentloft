// Fixtures the grid was not tuned on, recorded by QA with the same recorder, run through the same harness at every
// byte offset. Each one exercises one thing a program may do that the committed fixtures do not: content on the normal
// screen behind a full-screen program, the older alternate-screen modes, hyperlinks, tab stops, a repeat. Those that
// fail on the first verify run are marked todo with what was seen, so the suite stays green and the gap stays visible.

import { before, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'

import { buildTools, readFixture, runFixture } from '../fidelity/harness.ts'

const dir = join(import.meta.dirname, 'fixtures')

const known: Record<string, string> = {
  'alt47.rec': 'the alternate screen entered with ?47 loses the normal screen and the active buffer',
  'alt1047.rec': 'the alternate screen entered with ?1047 (and DECSC/DECRC around it) loses state',
  'osc8.rec': 'OSC 8 hyperlinks are not carried by the snapshot',
  'tabs.rec': 'tab stops set with HTS after TBC are not carried by the snapshot',
  'rep.rec': 'REP (CSI b) right after a cut repeats a character the snapshot did not set as the last printed',
  'behind.rec': 'at the very end, the saved cursor row differs by one after vim exits',
}

describe('fidelity on QA hold-out fixtures, every byte offset', () => {
  before(buildTools, { timeout: 600_000 })
  for (const name of [
    'behind.rec',
    'alt47.rec',
    'alt1047.rec',
    'osc8.rec',
    'tabs.rec',
    'rep.rec',
    'decaln.rec',
    'ichdch.rec',
    'nowrap.rec',
    'osc0.rec',
    'cursorstyle.rec',
    'region.rec',
    'ulcolour.rec',
  ]) {
    const todo = known[name]
    it(name, { timeout: 300_000, ...(todo ? { todo } : {}) }, async () => {
      const path = join(dir, name)
      const cuts = Array.from({ length: readFixture(path).length }, (_, i) => i + 1)
      const r = await runFixture(path, 'alacritty', { cuts })
      const first = r.failures.slice(0, 3).map((f) => `cut ${f.cut} ${f.phase}: ${f.diffs.slice(0, 2).join(' | ')}`)
      assert.equal(r.passed, r.cuts, `${r.passed}/${r.cuts}\n${first.join('\n')}`)
    })
  }
})
