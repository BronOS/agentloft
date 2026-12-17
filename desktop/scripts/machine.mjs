// The machine checks that need the real app: memory with one and two idle windows, and (on Linux) what real key
// presses deliver to a tab. Each starts the built app (dist/) and a throwaway daemon, like the e2e fixture.
//
//   node scripts/machine.mjs memory           offscreen; app.getAppMetrics() with 1 and 2 idle windows, and the daemon
//   node scripts/machine.mjs typing           VISIBLE: opens a window and types into it with wtype (type-linux.sh),
//                                             only while it has the keyboard; then compares the bytes the tab got
//   node scripts/machine.mjs latency [--keys N] [--synthetic] [--out DIR]
//                                             key to paint in the window (latency.js), keys into `cat` with 10
//                                             more idle shells open; real keys are VISIBLE (wtype), --synthetic
//                                             uses Playwright's keys offscreen. Then scripts/stats.mjs on the samples.
//
// Build first: `node build.mjs`, `cargo build -p agentloft-daemon -p aloft`, `pnpm -C client build`.

import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { asClick, daemon, freePort, launch, sandbox, shell, windowAt } from '../e2e/fixture.ts'

const here = dirname(fileURLToPath(import.meta.url))
const what = process.argv[2]
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
// As a click does: the app opens no window for a script on its own.
const openProject = (page, id) => asClick(page, (i) => window.agentloft.openProject(i), id)

async function setup() {
  const sb = sandbox()
  const port = await freePort()
  const d = await daemon(sb, port)
  return { sb, port, d, done: () => (d.stdin?.end(), sb.done()) }
}

/** MB of working set by Electron process type, and the total; the median of five samples a second apart. */
async function metrics(app) {
  const runs = []
  for (let i = 0; i < 5; i++) {
    const m = await app.evaluate(({ app }) => app.getAppMetrics().map((p) => ({ type: p.type, kb: p.memory.workingSetSize })))
    const by = {}
    for (const p of m) by[p.type] = (by[p.type] ?? 0) + p.kb
    runs.push({ by, total: m.reduce((s, p) => s + p.kb, 0), processes: m.length })
    await sleep(1000)
  }
  runs.sort((a, b) => a.total - b.total)
  const mid = runs[2]
  const mb = (kb) => Math.round(kb / 102.4) / 10
  return { totalMb: mb(mid.total), processes: mid.processes, byTypeMb: Object.fromEntries(Object.entries(mid.by).map(([k, v]) => [k, mb(v)])) }
}

function rssMb(pid) {
  const m = /VmRSS:\s+(\d+) kB/.exec(readFileSync(`/proc/${pid}/status`, 'utf8'))
  return m ? Math.round(Number(m[1]) / 102.4) / 10 : null
}

async function memory() {
  const s = await setup()
  try {
    const c = await shell(s.sb)
    const p = await c.call('project.add', { folder: s.sb.home })
    c.close()
    const app = await launch(s.sb)
    const first = await windowAt(app, `http://localhost:${s.port}/`)
    await first.waitForLoadState('networkidle')
    await sleep(3000) // idle: the page has settled
    const one = await metrics(app)
    await openProject(first, p.id)
    const second = await windowAt(app, `http://localhost:${s.port}/p/${p.id}`)
    await second.waitForLoadState('networkidle')
    await sleep(3000)
    const two = await metrics(app)
    const out = { platform: process.platform, offscreen: process.env.AGENTLOFT_E2E_SHOW !== '1', oneWindow: one, twoWindows: two, daemonRssMb: process.platform === 'linux' ? rssMb(s.d.pid) : null }
    console.log(JSON.stringify(out, null, 2))
    await app.close()
  } finally {
    s.done()
  }
}

// What each step must deliver to the tab, byte for byte, once.
const STEPS = [
  ['text abc', 'abc'],
  ['text привет', 'привет'],
  ['chord ctrl c', '\x03'],
  ['chord ctrl k', '\x0b'],
  ['chord ctrl z', '\x1a'],
  ['chord ctrl a', '\x01'],
  ['dead dead_acute e', 'é'],
  ['dead dead_diaeresis u', 'ü'],
  ['text Ёлка ёж', 'Ёлка ёж'],
]

async function typing() {
  if (process.platform !== 'linux') throw new Error('typing here is the Linux check; macOS uses desktop/driver')
  process.env.AGENTLOFT_E2E_SHOW = '1'
  const s = await setup()
  const log = join(s.sb.dir, 'typed.bin')
  try {
    const c = await shell(s.sb)
    const p = await c.call('project.add', { folder: s.sb.home })
    // A raw tab: every byte the terminal sends lands in the file as it is, nothing echoed or interpreted.
    await c.call('terminal.open', {
      project: p.id,
      launch: { kind: 'command', argv: ['sh', '-c', 'stty raw -echo; exec cat >"$1"', 'typed', log] },
      title: 'keys',
      cols: 80,
      rows: 24,
    })
    c.close()
    const app = await launch(s.sb)
    const first = await windowAt(app, `http://localhost:${s.port}/`)
    await openProject(first, p.id)
    const w = await windowAt(app, `http://localhost:${s.port}/p/${p.id}`)
    await app.evaluate(({ BrowserWindow }, url) => BrowserWindow.getAllWindows().find((x) => x.webContents.getURL() === url)?.focus(), w.url())
    // A click gives the terminal the keys (the page's focus model), as a person would.
    await w.locator('.xterm-screen').first().click()
    const steps = join(s.sb.dir, 'steps.txt')
    writeFileSync(steps, STEPS.map(([step]) => step).join('\n') + '\n')
    const r = spawnSync(join(here, 'type-linux.sh'), [String(app.process().pid), steps], { encoding: 'utf8' })
    const expected = STEPS.map(([, bytes]) => bytes).join('')
    const want = Buffer.from(expected, 'utf8')
    for (let i = 0; i < 50 && !(existsSync(log) && readFileSync(log).length >= want.length); i++) await sleep(100)
    await sleep(300) // anything sent twice arrives right behind
    const got = existsSync(log) ? readFileSync(log) : Buffer.alloc(0)
    const rows = []
    let at = 0
    for (const [step, bytes] of STEPS) {
      const b = Buffer.from(bytes, 'utf8')
      const seen = got.subarray(at, at + b.length)
      rows.push({ step, ok: seen.equals(b), want: b.toString('hex'), got: seen.toString('hex') })
      at += b.length
    }
    const extra = got.subarray(at)
    console.log(JSON.stringify({ driver: r.stderr.trim(), driverExit: r.status, rows, extra: extra.toString('hex') }, null, 2))
    const pass = r.status === 0 && rows.every((x) => x.ok) && extra.length === 0
    console.log(pass ? 'PASS: every step arrived once and unchanged' : 'FAIL: see the rows above')
    await app.close()
    process.exitCode = pass ? 0 : 1
  } finally {
    s.done()
  }
}

async function latency() {
  const arg = (n, d) => (process.argv.includes(n) ? process.argv[process.argv.indexOf(n) + 1] : d)
  const keys = Number(arg('--keys', '300'))
  const synthetic = process.argv.includes('--synthetic')
  if (!synthetic) process.env.AGENTLOFT_E2E_SHOW = '1'
  const out = arg('--out', join(here, '../test-results/latency'))
  mkdirSync(out, { recursive: true })
  const s = await setup()
  try {
    const c = await shell(s.sb)
    const p = await c.call('project.add', { folder: s.sb.home })
    // Ten idle shells beside the one measured: 11 terminals open, as the budget says.
    for (let i = 0; i < 10; i++) await c.call('terminal.open', { project: p.id, launch: { kind: 'command', argv: ['/bin/sh'] }, cols: 80, rows: 24 })
    await c.call('terminal.open', { project: p.id, launch: { kind: 'command', argv: ['/bin/cat'] }, title: 'cat', cols: 80, rows: 24 })
    c.close()
    const app = await launch(s.sb)
    await app.context().addInitScript({ path: join(here, 'latency.js') })
    const first = await windowAt(app, `http://localhost:${s.port}/`)
    await openProject(first, p.id)
    const w = await windowAt(app, `http://localhost:${s.port}/p/${p.id}`)
    await app.evaluate(({ BrowserWindow }, url) => BrowserWindow.getAllWindows().find((x) => x.webContents.getURL() === url)?.focus(), w.url())
    // A click gives the terminal the keys (the page's focus model), as a person would.
    await w.locator('.xterm-screen').first().click()
    const letters = Array.from({ length: keys }, (_, i) => String.fromCharCode(97 + (i % 26)))
    let driver
    if (synthetic) {
      for (const [i, k] of letters.entries()) {
        await w.keyboard.press(k)
        await sleep(i % 64 === 63 ? 120 : 70)
        if (i % 64 === 63) await w.keyboard.press('Enter')
      }
      driver = { sent: letters }
    } else {
      const steps = join(s.sb.dir, 'steps.txt')
      writeFileSync(steps, letters.map((k, i) => (i % 64 === 63 ? `text ${k}\nkey Return` : `text ${k}`)).join('\n') + '\n')
      const r = spawnSync(join(here, 'type-linux.sh'), [String(app.process().pid), steps], { encoding: 'utf8' })
      driver = r.status === 0 ? { sent: letters } : { error: r.stderr.trim(), sent: [] }
    }
    await sleep(1200)
    const run = await w.evaluate(() => window.agentloftLatency.run())
    writeFileSync(join(out, 'samples.json'), JSON.stringify(run))
    writeFileSync(join(out, 'driver-log.json'), JSON.stringify(driver))
    await app.close()
    const st = spawnSync(process.execPath, [join(here, 'stats.mjs'), join(out, 'samples.json'), '--skip', '20', '--p99-ms', '10'], { encoding: 'utf8' })
    console.log(st.stdout.trim())
    process.exitCode = st.status ?? 1
  } finally {
    s.done()
  }
}

if (what === 'memory') await memory()
else if (what === 'latency') await latency()
else if (what === 'typing') await typing()
else {
  console.error('usage: node scripts/machine.mjs memory | typing | latency [--keys N] [--synthetic] [--out DIR]')
  process.exit(2)
}
