// The latency of a run: p50/p90/p99/max over every key, plus where the time went (median per stage).
// Usage: node scripts/stats.mjs <samples.json> [--skip N] [--driver driver-log.json] [--p99-ms N]
//   --skip N     leave the first N keys out (warm-up), from both the samples and the driver's count
//   --driver     the driver's log (default: driver-log.json beside the samples, when there): every key it sent must
//                have a sample
//   --p99-ms N   exit 1 when p99 is over N ms
// A missed key (no data, no echo or no render within the page's timeout) and a key the driver sent that has no
// sample both count as failures: they enter the percentiles as infinitely slow, so they cannot make a run look
// faster, and any of them fails a --p99-ms gate.
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const args = process.argv.slice(2)
const file = args[0]
if (!file) throw new Error('usage: stats.mjs <samples.json> [--skip N] [--driver driver-log.json] [--p99-ms N]')
const opt = (name) => {
  const i = args.indexOf(name)
  return i < 0 ? undefined : args[i + 1]
}
const skip = Number(opt('--skip') ?? 0)
const budget = opt('--p99-ms') === undefined ? undefined : Number(opt('--p99-ms'))
const driverPath = opt('--driver') ?? join(dirname(file), 'driver-log.json')

const run = JSON.parse(readFileSync(file, 'utf8'))
if (run.visible === false || run.focused === false)
  console.log(`WARNING: the window was ${run.visible ? '' : 'hidden '}${run.focused ? '' : 'unfocused'} at the last write: timers and frames are throttled`)

const samples = run.samples.slice(skip)
const timed = samples.filter((s) => s.latency !== null)
const missed = samples.filter((s) => s.latency === null)

let unseen = 0
if (existsSync(driverPath)) {
  const driver = JSON.parse(readFileSync(driverPath, 'utf8'))
  if (driver.error) throw new Error(`the driver failed: ${driver.error}`)
  const sent = driver.sent.length - skip
  unseen = Math.max(0, sent - samples.length)
  console.log(`driver sent ${sent} keys after warm-up; the page has ${samples.length} samples (${timed.length} timed, ${missed.length} missed)${unseen ? `; ${unseen} keys never seen by the page` : ''}`)
} else {
  console.log(`no driver log at ${driverPath}: only the page's own samples are counted`)
}

const failures = missed.length + unseen
const values = [...timed.map((s) => s.latency), ...Array(failures).fill(Infinity)].sort((a, b) => a - b)
const q = (p) => (values.length ? values[Math.min(values.length - 1, Math.ceil(p * values.length) - 1)] : NaN)
const reasons = Object.entries(Object.groupBy(missed, (s) => s.missed ?? 'unknown')).map(([k, v]) => `${k} ${v.length}`)
console.log(
  `${run.renderer} via ${run.transport}${run.synthetic ? ' (synthetic keys)' : ''}: keys=${values.length} failures=${failures}` +
    `${reasons.length ? ` (${reasons.join(', ')}${unseen ? `, unseen ${unseen}` : ''})` : unseen ? ` (unseen ${unseen})` : ''}` +
    ` p50=${q(0.5)} p90=${q(0.9)} p99=${q(0.99)} max=${values.at(-1)} ms`,
)
const stage = (a, b) => {
  const v = timed.map((s) => s[b] - s[a]).sort((x, y) => x - y)
  return v.length ? v[Math.ceil(v.length / 2) - 1] : NaN
}
console.log(
  `median stages: keydown dispatch ${stage('t0', 'tKeydown')}, to send ${stage('tKeydown', 'tSend')}, ` +
    `to echo frame ${stage('tSend', 'tFrame')}, to parsed ${stage('tFrame', 'tParsed')}, to render ${stage('tParsed', 't1')} ms`,
)
if (budget !== undefined) {
  const pass = q(0.99) <= budget && failures === 0
  console.log(`${pass ? 'PASS' : 'FAIL'}: p99 ${q(0.99)} ms against ${budget} ms, ${failures} failed keys`)
  if (!pass) process.exit(1)
}
