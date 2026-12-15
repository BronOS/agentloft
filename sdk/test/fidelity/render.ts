// Debug aid: renders a fixture in xterm.js and prints every line of the buffer. Usage: node test/fidelity/render.ts FILE
import { feed, newTerminal, readFixture } from './harness.ts'

const fixture = readFixture(process.argv[2]!)
const t = newTerminal(fixture.header.cols, fixture.header.rows)
await feed(t, fixture, 0, fixture.length, true)
const b = t.buffer.active
console.log(JSON.stringify(fixture.header), b.type)
for (let y = 0; y < b.length; y++) console.log(b.getLine(y)!.translateToString(true))
