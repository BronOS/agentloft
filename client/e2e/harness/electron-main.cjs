// The many-terminals spike in Electron: one BrowserWindow (context isolation on, no Node in the page) on the spike
// page, measured like run.ts measures Chromium, and one `RESULT {json}` line on stdout. Started by
// `run.ts --electron <electron binary>`, which passes the sign-in link in HARNESS_URL. Nothing here ships.

const { app, BrowserWindow } = require('electron')

const LINK = process.env.HARNESS_URL
const FLOOD = process.env.HARNESS_FLOOD
const FLOOD_SECS = Number(process.env.HARNESS_FLOOD_SECS || 8)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const mb = (kb) => Math.round(kb / 1024)
const t00 = Date.now()
/** Progress on stderr (the runner passes it through). */
const step = (s) => console.error(`[${((Date.now() - t00) / 1000).toFixed(1)}s] ${s}`)

async function main() {
  step('ready')
  const win = new BrowserWindow({
    width: 1600,
    height: 1000,
    useContentSize: true,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
  })
  const wc = win.webContents
  const consoleLines = []
  wc.on('console-message', (e) => {
    const text = e.message ?? ''
    if (/webgl|context|too many/i.test(text)) consoleLines.push(text)
  })
  const js = (code) => wc.executeJavaScript(code, true)
  const heapMb = async () => {
    const { metrics } = await wc.debugger.sendCommand('Performance.getMetrics')
    return Math.round(metrics.find((m) => m.name === 'JSHeapUsedSize').value / 1048576)
  }
  /** app.getAppMetrics(): working set (RSS on Linux) by process type, MB. */
  const procs = () => {
    const ms = app.getAppMetrics()
    const tab = ms.filter((m) => m.type === 'Tab').map((m) => m.memory.workingSetSize)
    return {
      renderer: mb(Math.max(0, ...tab)),
      gpu: mb(ms.filter((m) => m.type === 'GPU').reduce((s, m) => s + m.memory.workingSetSize, 0)),
      total: mb(ms.reduce((s, m) => s + m.memory.workingSetSize, 0)),
      types: ms.map((m) => `${m.type}:${mb(m.memory.workingSetSize)}`),
    }
  }
  const sample = async () => ({ heapMb: await heapMb(), rss: procs() })

  step('loading')
  await win.loadURL(LINK)
  step('loaded')
  // Attached after the load: a command sent to the blank page before it never answered.
  wc.debugger.attach('1.3')
  await wc.debugger.sendCommand('Performance.enable')
  const t0 = Date.now()
  while (!(await js('!!(window.harness && (window.harness.ready() || window.harness.error))'))) {
    if (Date.now() - t0 > 60000) throw new Error(`not ready in 60 s: ${JSON.stringify(await js('window.harness && window.harness.stats()'))}`)
    await sleep(200)
  }
  const error = await js('window.harness.error')
  if (error) throw new Error(error)
  await sleep(3000)
  const idle = { ...(await sample()), stats: await js('window.harness.stats()') }
  step('idle measured')

  // Typing: a click on a pane, then keys, through Chromium's input path (sendInputEvent).
  const tabs = await js('window.harness.tabs')
  const typing = []
  for (const i of [10, 0, 8, 5, 9].filter((k) => k < tabs.length)) {
    const t = tabs[i]
    await js(`window.harness.overlay(${i === 10})`)
    const r = await js(`(() => { const b = document.querySelector('.pane[data-terminal="${t}"]').getBoundingClientRect(); return { x: Math.round(b.x + b.width / 2), y: Math.round(b.y + b.height / 2) } })()`)
    wc.sendInputEvent({ type: 'mouseDown', x: r.x, y: r.y, button: 'left', clickCount: 1 })
    wc.sendInputEvent({ type: 'mouseUp', x: r.x, y: r.y, button: 'left', clickCount: 1 })
    await sleep(100)
    const mark = `MK${t}Q`
    for (const ch of `echo ${mark}`) wc.sendInputEvent({ type: 'char', keyCode: ch })
    wc.sendInputEvent({ type: 'keyDown', keyCode: 'Return' })
    wc.sendInputEvent({ type: 'char', keyCode: '\r' })
    wc.sendInputEvent({ type: 'keyUp', keyCode: 'Return' })
    await sleep(700)
    const tails = await js(`window.harness.tabs.map((x) => window.harness.tail(x))`)
    typing.push({ place: i, ok: tails.every((tail, j) => tail.includes(mark) === (j === i)) })
  }
  await js('window.harness.overlay(true)')
  step('typing checked')

  const before = await js('window.harness.bytes()')
  const f0 = Date.now()
  await js(`window.harness.send(${JSON.stringify(FLOOD)})`)
  const samples = []
  let done = false
  while (Date.now() - f0 < FLOOD_SECS * 1000 || !done) {
    await sleep(1000)
    samples.push({ ...(await sample()), fps: await js('window.harness.stats().fps') })
    done = await js(`window.harness.tabs.every((t) => window.harness.tail(t).includes('\\nFLOOD_DONE'))`)
    if (Date.now() - f0 > 60000) break
  }
  step('flood measured')
  const stats = await js('window.harness.stats()')
  const max = (k) => Math.max(...samples.map(k))
  const flood = {
    secs: (Date.now() - f0) / 1000,
    done,
    mb: Math.round(((await js('window.harness.bytes()')) - before) / 1048576),
    peakHeapMb: max((s) => s.heapMb),
    peakRendererMb: max((s) => s.rss.renderer),
    peakGpuMb: max((s) => s.rss.gpu),
    peakTotalMb: max((s) => s.rss.total),
    minFps: Math.min(...samples.map((s) => s.fps)),
    longTaskMs: stats.longTaskMs,
    gl: stats.gl,
  }
  const gpu = await app.getGPUInfo('basic').catch(() => null)
  console.log(
    'RESULT ' +
      JSON.stringify({
        browser: 'electron',
        version: process.versions.electron,
        chrome: process.versions.chrome,
        ozone: app.commandLine.getSwitchValue('ozone-platform') || app.commandLine.getSwitchValue('ozone-platform-hint') || null,
        gpuDevice: gpu && gpu.gpuDevice ? gpu.gpuDevice.find((d) => d.active) || gpu.gpuDevice[0] : null,
        idle,
        typing,
        flood,
        console: consoleLines,
      }),
  )
}

app.whenReady().then(
  () =>
    main().then(
      () => app.quit(),
      (e) => {
        console.error(e)
        app.exit(1)
      },
    ),
  () => app.exit(1),
)
