// Runs the many-terminals measurement and prints what it measured, one JSON line per run. Chromium through Playwright
// (headed by default: a real GPU), or Electron with --electron. Nothing here ships.
//
//   node client/e2e/harness/run.ts [--n 11] [--headless] [--no-build] [--flood-secs 8]
//   node client/e2e/harness/run.ts --n 11 --electron <electron binary> [--electron-flags=--ozone-platform-hint=auto]
//
// The debug daemon must be built (target/debug/agentloft-daemon and aloft). The page is built to $HARNESS_OUT (else
// <tmp>/agentloft-harness) first unless --no-build.

import { execFile, execFileSync, spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { chromium, type Page } from '@playwright/test'
import { buildPage } from './build.ts'
import { startDaemon } from './daemon.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const OUT = process.env.HARNESS_OUT ?? join(tmpdir(), 'agentloft-harness')
const { values: opt } = parseArgs({
  options: {
    n: { type: 'string', default: '11' },
    headless: { type: 'boolean', default: false },
    'no-build': { type: 'boolean', default: false },
    'flood-secs': { type: 'string', default: '8' },
    electron: { type: 'string' },
    'electron-flags': { type: 'string', default: '' },
  },
})
const N = Number(opt.n)
const FLOOD_SECS = Number(opt['flood-secs'])
/** Ten bursts of 2 MB per terminal: a few seconds of output in every one at once. */
export const FLOOD = 'for i in 1 2 3 4 5 6 7 8 9 10; do yes | head -c 2000000; done; echo FLOOD_DONE\n'
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const mb = (kb: number) => Math.round(kb / 1024)

function gpuMemMb(): number | null {
  try {
    return Number(execFileSync('nvidia-smi', ['--query-gpu=memory.used', '--format=csv,noheader,nounits'], { encoding: 'utf8' }).trim())
  } catch {
    return null
  }
}

/** RSS (MB) of a browser's processes by kind: the largest renderer, the GPU process, all of them. The browser is
 * found among this runner's descendants by its command line (the daemon and its shells are descendants too). */
function rssTree(rootPid: number, browserArgs = /ms-playwright|chrom/): Promise<{ renderer: number; gpu: number; total: number }> {
  return new Promise((resolve, reject) =>
    execFile('ps', ['-eo', 'pid=,ppid=,rss=,args='], { maxBuffer: 16 << 20 }, (err, out) => {
      if (err) return reject(err)
      const rows = out
        .trim()
        .split('\n')
        .map((l) => {
          const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/.exec(l)!
          return { pid: Number(m[1]), ppid: Number(m[2]), rss: Number(m[3]), args: m[4]! }
        })
      const mine = new Set([rootPid])
      for (let grew = true; grew; ) {
        grew = false
        for (const r of rows)
          if (!mine.has(r.pid) && mine.has(r.ppid)) {
            mine.add(r.pid)
            grew = true
          }
      }
      const tree = rows.filter((r) => mine.has(r.pid) && r.pid !== rootPid && browserArgs.test(r.args))
      resolve({
        renderer: mb(Math.max(0, ...tree.filter((r) => r.args.includes('--type=renderer')).map((r) => r.rss))),
        gpu: mb(tree.filter((r) => r.args.includes('--type=gpu-process')).reduce((s, r) => s + r.rss, 0)),
        total: mb(tree.reduce((s, r) => s + r.rss, 0)),
      })
    }),
  )
}

async function chromiumRun(link: string) {
  const gpu0 = gpuMemMb()
  const browser = await chromium.launch({ headless: opt.headless })
  const pid = process.pid
  const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } })
  const consoleLines: string[] = []
  page.on('console', (m) => {
    if (/webgl|context|too many/i.test(m.text())) consoleLines.push(`${m.type()}: ${m.text()}`)
  })
  page.on('pageerror', (e) => consoleLines.push(`pageerror: ${e.message}`))
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Performance.enable')
  const heapMb = async () => {
    const { metrics } = await cdp.send('Performance.getMetrics')
    return Math.round(metrics.find((m) => m.name === 'JSHeapUsedSize')!.value / 1048576)
  }
  const sample = async () => ({ heapMb: await heapMb(), rss: await rssTree(pid), gpuMemMb: gpuMemMb() })

  await page.goto(link)
  await page.waitForFunction(() => window.harness?.ready() || window.harness?.error, null, { timeout: 60_000 })
  const error = await page.evaluate(() => window.harness.error)
  if (error) throw new Error(error)
  await sleep(3000)
  const idle = { ...(await sample()), stats: await page.evaluate(() => window.harness.stats()) }
  const typing = await typingCheck(page)
  const flood = await floodRun(page, sample)
  await browser.close()
  return { browser: opt.headless ? 'chromium-headless' : 'chromium', version: browser.version(), gpu0, idle, typing, flood, console: consoleLines }
}

/** Clicks a pane, types a marker, and checks that it reached that terminal and no other. */
async function typingCheck(page: Page) {
  const tabs = await page.evaluate(() => window.harness.tabs)
  const picks = [10, 0, 8, 5, 9].filter((i) => i < tabs.length)
  const results: { place: number; ok: boolean }[] = []
  for (const i of picks) {
    const t = tabs[i]!
    await page.evaluate((overlay) => window.harness.overlay(overlay), i === 10)
    await page.locator(`.pane[data-terminal="${t}"]`).click()
    const mark = `MK${t}Q`
    await page.keyboard.type(`echo ${mark}`)
    await page.keyboard.press('Enter')
    await sleep(700)
    const tails = await page.evaluate((ts) => ts.map((x) => window.harness.tail(x)), tabs)
    const ok = tails.every((tail, j) => tail.includes(mark) === (j === i))
    results.push({ place: i, ok })
  }
  await page.evaluate(() => window.harness.overlay(true))
  return results
}

async function floodRun<S extends { heapMb: number; rss: { renderer: number; gpu: number; total: number }; gpuMemMb: number | null }>(
  page: Page,
  sample: () => Promise<S>,
) {
  const before = await page.evaluate(() => window.harness.bytes())
  const t0 = Date.now()
  await page.evaluate((cmd) => window.harness.send(cmd), FLOOD)
  const samples: (S & { fps: number })[] = []
  let done = false
  while (Date.now() - t0 < FLOOD_SECS * 1000 || !done) {
    await sleep(1000)
    samples.push({ ...(await sample()), fps: await page.evaluate(() => window.harness.stats().fps) })
    done = await page.evaluate(() => window.harness.tabs.every((t) => window.harness.tail(t).includes('\nFLOOD_DONE')))
    if (Date.now() - t0 > 60_000) break
  }
  const stats = await page.evaluate(() => window.harness.stats())
  return {
    secs: (Date.now() - t0) / 1000,
    done,
    mb: Math.round(((await page.evaluate(() => window.harness.bytes())) - before) / 1048576),
    peakHeapMb: Math.max(...samples.map((s) => s.heapMb)),
    peakRendererMb: Math.max(...samples.map((s) => s.rss.renderer)),
    peakGpuMb: Math.max(...samples.map((s) => s.rss.gpu)),
    peakTotalMb: Math.max(...samples.map((s) => s.rss.total)),
    peakGpuMemMb: Math.max(...samples.map((s) => s.gpuMemMb ?? 0)),
    minFps: Math.min(...samples.map((s) => s.fps)),
    longTaskMs: stats.longTaskMs,
    gl: stats.gl,
  }
}

async function electronRun(link: string, bin: string) {
  const args = [...opt['electron-flags'].split(' ').filter(Boolean), join(HERE, 'electron-main.cjs')]
  const child = spawn(bin, args, {
    env: { ...process.env, HARNESS_URL: link, HARNESS_FLOOD: FLOOD, HARNESS_FLOOD_SECS: String(FLOOD_SECS) },
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  let result: unknown = null
  createInterface({ input: child.stdout! }).on('line', (l) => {
    if (l.startsWith('RESULT ')) result = JSON.parse(l.slice(7))
    else process.stderr.write(`electron: ${l}\n`)
  })
  await new Promise((r) => child.once('exit', r))
  if (!result) throw new Error('electron printed no result')
  return result
}

if (!opt['no-build']) buildPage(OUT)
const daemon = await startDaemon(OUT)
try {
  const link = await daemon.link({ n: N, folder: daemon.folder })
  const result = opt.electron ? await electronRun(link, opt.electron) : await chromiumRun(link)
  console.log(JSON.stringify({ n: N, ...(result as object) }))
} finally {
  await daemon.stop()
}
