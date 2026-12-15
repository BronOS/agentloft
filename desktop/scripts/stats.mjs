// Prints p50/p90/p99/max of a samples.json written by the page, plus where the time went (median per stage).
// Usage: node scripts/stats.mjs <samples.json> [--skip N]   (N warm-up keys left out, default 0)
import { readFileSync } from 'node:fs'

const [file, ...rest] = process.argv.slice(2)
if (!file) throw new Error('usage: stats.mjs <samples.json> [--skip N]')
const skip = rest[0] === '--skip' ? Number(rest[1]) : 0
const run = JSON.parse(readFileSync(file, 'utf8'))
if (run.visible === false || run.focused === false)
  console.log(`WARNING: the window was ${run.visible ? '' : 'hidden '}${run.focused ? '' : 'unfocused'} at the last write: timers and frames are throttled`)
const samples = run.samples.slice(skip)
const q = (values, p) => {
  const v = [...values].sort((a, b) => a - b)
  return v.length ? v[Math.min(v.length - 1, Math.ceil(p * v.length) - 1)] : NaN
}
const done = samples.filter((s) => s.latency !== null)
const lat = done.map((s) => s.latency)
const stage = (a, b) => q(done.map((s) => s[b] - s[a]), 0.5)
console.log(
  `${run.renderer} via ${run.transport}${run.synthetic ? ' (synthetic keys)' : ''}: n=${done.length} missed=${samples.length - done.length}` +
    ` p50=${q(lat, 0.5)} p90=${q(lat, 0.9)} p99=${q(lat, 0.99)} max=${Math.max(...lat)} ms`,
)
console.log(
  `median stages: keydown dispatch ${stage('t0', 'tKeydown')}, to send ${stage('tKeydown', 'tSend')}, ` +
    `to echo frame ${stage('tSend', 'tFrame')}, to parsed ${stage('tFrame', 'tParsed')}, to render ${stage('tParsed', 't1')} ms`,
)
