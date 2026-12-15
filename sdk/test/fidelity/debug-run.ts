// Debug aid: runs the harness on one fixture with given cuts (CUTS=a,b,c, or all up to UPTO) and prints the failures.
import { join } from 'node:path'
import { cutPoints, fixturesDir, readFixture, runFixture } from './harness.ts'

const [name, grid = 'alacritty'] = process.argv.slice(2)
const path = join(fixturesDir, name!)
let cuts = process.env['CUTS'] ? process.env['CUTS'].split(',').map(Number) : cutPoints(readFixture(path))
if (process.env['UPTO']) cuts = cuts.filter((c) => c <= Number(process.env['UPTO']))
const r = await runFixture(path, grid, { cuts })
console.log(r.passed, '/', r.cuts)
for (const f of r.failures.slice(0, Number(process.env['N'] ?? 4))) console.log(f.cut, f.phase, '\n  ' + f.diffs.join('\n  '))
