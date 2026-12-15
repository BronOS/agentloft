// Scrubs a recorded fixture: replaces each FROM with a TO of the same byte length across the whole output (so a
// string split between two chunks is caught too), keeping every chunk's length, so offsets and cuts stay the same.
// Usage: node test/fidelity/scrub.ts IN OUT NOTE FROM=>TO...
import { writeFileSync } from 'node:fs'
import { encodeFixture, readFixture } from './harness.ts'

const [input, output, note, ...pairs] = process.argv.slice(2)
const fixture = readFixture(input!)
if (fixture.events.some((e) => e.kind !== 'output')) throw new Error('scrubbing a fixture with resizes is not supported')
const chunks = fixture.events.map((e) => (e.kind === 'output' ? e.bytes : new Uint8Array()))
const whole = Buffer.concat(chunks)
for (const pair of pairs) {
  const [from, to] = pair.split('=>').map((s) => Buffer.from(s!))
  if (!from || !to || from.length !== to.length) throw new Error(`not the same length: ${pair}`)
  let count = 0
  for (let at = whole.indexOf(from); at >= 0; at = whole.indexOf(from, at + 1)) {
    to.copy(whole, at)
    count++
  }
  console.log(`${count} x ${JSON.stringify(from.toString())}`)
}
let at = 0
const scrubbed = chunks.map((c) => whole.subarray(at, (at += c.length)))
writeFileSync(output!, encodeFixture({ ...fixture.header, note: note! }, scrubbed))
