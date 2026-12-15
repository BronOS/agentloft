// Debug aid: shows both terminals' lines around a failing cut. Usage: node test/fidelity/debug.ts FIXTURE CUT [GRID]
import { join } from 'node:path'
import { feed, fixturesDir, newTerminal, readFixture, snapshotsAt, write } from './harness.ts'
import { compareTerminals } from './compare.ts'

const [name, cutText, grid = 'alacritty'] = process.argv.slice(2)
const path = join(fixturesDir, name!)
const cut = Number(cutText)
const fixture = readFixture(path)
const snap = snapshotsAt(grid, path, [cut]).get(cut)!
const ref = newTerminal(fixture.header.cols, fixture.header.rows)
await feed(ref, fixture, 0, cut, true)
const t = newTerminal(fixture.header.cols, fixture.header.rows)
t.reset()
t.resize(snap.cols, snap.rows)
await write(t, snap.bytes)
console.log(compareTerminals(ref, t, 50).join('\n'))
const show = (label: string, term: typeof ref) => {
  const b = term.buffer.active
  console.log(label, b.type, 'cursor', b.cursorX, b.cursorY, 'baseY', b.baseY)
  for (let y = 0; y < b.length; y++) {
    const l = b.getLine(y)!
    console.log(String(y).padStart(3), l.isWrapped ? 'W' : ' ', JSON.stringify(l.translateToString(true)))
  }
}
if (process.env['SHOW']) { show('reference', ref); show('snapshot', t) }
const all = new Uint8Array(fixture.events.flatMap((e) => (e.kind === 'output' ? [...e.bytes] : [])))
const from = Math.max(0, cut - Number(process.env['BEFORE'] ?? 200))
console.log('bytes before the cut:', JSON.stringify(new TextDecoder().decode(all.subarray(from, cut))))
console.log('snapshot:', JSON.stringify(new TextDecoder().decode(snap.bytes)).slice(0, Number(process.env['SNAP'] ?? 300)))
console.log('snapshot end:', JSON.stringify(new TextDecoder().decode(snap.bytes.subarray(-Number(process.env['SNAPEND'] ?? 0)))))
if (process.env['ROW']) {
  for (const [label, term] of [['reference', ref], ['snapshot', t]] as const) {
    const line = term.buffer.active.getLine(Number(process.env['ROW']))!
    const cells = []
    for (let x = 0; x < term.cols; x++) cells.push(line.getCell(x)?.getChars() || '.')
    console.log(label, JSON.stringify(cells.join('|')))
  }
}
