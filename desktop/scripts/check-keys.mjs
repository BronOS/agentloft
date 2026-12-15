// Checks a `keys` run: what the page sent to the terminal after the driver's marker key `x`, against the rule that
// Cmd shortcuts stay in the app (nothing sent; a paste sends only the pasted text) and Ctrl+C/Z/D reach the shell.
// Usage: node scripts/check-keys.mjs <test dir>   (reads input-log.json and driver-log.json there)
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const dir = process.argv[2]
if (!dir) throw new Error('usage: check-keys.mjs <test dir>')
const driver = JSON.parse(readFileSync(join(dir, 'driver-log.json'), 'utf8'))
if (driver.error) throw new Error(`the driver failed: ${driver.error}`)
const log = JSON.parse(readFileSync(join(dir, 'input-log.json'), 'utf8'))
const start = log.findLastIndex((e) => e.data === 'x')
if (start < 0) throw new Error('the marker key x never reached the terminal: was the window in front?')
const after = log.slice(start + 1).map((e) => e.data)

const expected = [...(driver.pasteMarker ? [{ paste: driver.pasteMarker }] : []), '\x03', '\x1a', '\x04']
const show = (d) => JSON.stringify(d)
const problems = []
if (after.length !== expected.length) problems.push(`expected ${expected.length} inputs after the marker, got ${after.length}: ${after.map(show).join(' ')}`)
expected.forEach((want, i) => {
  const got = after[i]
  if (typeof want === 'string' ? got !== want : !(got ?? '').includes(want.paste))
    problems.push(`input ${i + 1}: expected ${typeof want === 'string' ? show(want) : `a paste holding ${show(want.paste)}`}, got ${show(got)}`)
})
const sent = driver.sent.map((s) => s.key).join(', ')
if (problems.length) {
  console.log(`FAIL keys (${sent})\n  ${problems.join('\n  ')}`)
  process.exit(1)
}
console.log(`PASS keys (${sent}): Cmd keys sent nothing${driver.pasteMarker ? ' but the paste' : ''}; Ctrl+C/Z/D reached the terminal`)
