// The machine checks that need the real app: memory with one and two idle windows, and (on Linux) what real key
// presses deliver to a tab. Each starts the built app (dist/) and a throwaway daemon, like the e2e fixture.
//
//   node scripts/machine.mjs memory           offscreen; app.getAppMetrics() with 1 and 2 idle windows, and the daemon
//   node scripts/machine.mjs typing           VISIBLE: opens a window and types into it with wtype (type-linux.sh),
//                                             only while it has the keyboard; then compares the bytes the tab got
//
// Build first: `node build.mjs`, `cargo build -p agentloft-daemon -p aloft`, `pnpm -C client build`.

import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { daemon, freePort, launch, sandbox, shell, windowAt } from '../e2e/fixture.ts'

const here = dirname(fileURLToPath(import.meta.url))
const what = process.argv[2]
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const openProject = (page, id) => page.evaluate((i) => window.agentloft.openProject(i), id)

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
    await w.getByRole('textbox', { name: 'Terminal input' }).focus()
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

if (what === 'memory') await memory()
else if (what === 'typing') await typing()
else {
  console.error('usage: node scripts/machine.mjs memory | typing')
  process.exit(2)
}
