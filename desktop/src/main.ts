// The spike's page: one xterm.js terminal, wired to the daemon (or the local echo stub), with the keyboard rules
// and the latency instrumentation. It renders at the pty's size, not the window's: a client that does not own the
// size shows the terminal clipped or padded, and Fit takes the size.

import '@xterm/xterm/css/xterm.css'
import './style.css'
import { Terminal } from '@xterm/xterm'
import { Unicode11Addon } from '@xterm/addon-unicode11'
import { WebglAddon } from '@xterm/addon-webgl'
import { loadConfig, snapshot, writeTestFile, type Config } from './config.ts'
import { shortcut } from './keys.ts'
import { Latency } from './latency.ts'
import { muteQueries } from './mute-queries.ts'
import { errors, pageState, syntheticTyping, visualFixture } from './selftest.ts'
import { EchoStub } from './stub.ts'
import { proposeViewport } from './viewport.ts'
import type { Size, Transport } from './transport.ts'

const FONT_SIZES = [9, 10, 11, 12, 13, 14, 16, 18, 20, 24, 28, 32]
const FONT_DEFAULT = 13
const FOCUS_REPORTS = new Set(['\x1b[I', '\x1b[O'])

// Written with every samples file: a run in a hidden or unfocused window is throttled and does not count.
const windowState = () => ({ visible: document.visibilityState === 'visible', focused: document.hasFocus() })

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T

async function connect(config: Config): Promise<Transport> {
  if (!config.url) return new EchoStub()
  const { DaemonTransport } = await import('./daemon.ts')
  return DaemonTransport.connect(config)
}

async function main(): Promise<void> {
  const config = await loadConfig()
  const term = new Terminal({
    allowProposedApi: true, // the unicode version switch
    macOptionIsMeta: false, // Option composes characters (dead keys); it is not Meta
    fontFamily: 'Menlo, Monaco, monospace',
    fontSize: FONT_DEFAULT,
    scrollback: 1000,
    cursorBlink: false,
  })
  term.loadAddon(new Unicode11Addon())
  term.unicode.activeVersion = '11'
  term.open($('term'))

  let renderer = 'dom'
  if (config.renderer !== 'dom') {
    try {
      const webgl = new WebglAddon()
      webgl.onContextLoss(() => {
        webgl.dispose()
        renderer = 'dom (webgl context lost)'
        status()
      })
      term.loadAddon(webgl)
      renderer = 'webgl'
    } catch (e) {
      renderer = `dom (webgl failed: ${e})`
    }
  }
  muteQueries(term)

  const transport = await connect(config)
  let synthetic = false
  let size: Size = { cols: term.cols, rows: term.rows, owner: null }

  // Latency: the keydown is seen in the capture phase, before xterm.js handles it.
  const latency = new Latency((samples) => {
    if (config.testDir) writeTestFile('samples.json', { renderer, transport: transport.label, synthetic, ...windowState(), samples })
  })
  $('term').addEventListener('keydown', (e) => latency.keydown(e), { capture: true })
  term.onRender(() => latency.render())

  // Every payload sent as the person's input, kept in test mode so the shortcut checks can assert on it.
  const inputLog: { t: number; data: string }[] = []
  let inputTimer: ReturnType<typeof setTimeout> | undefined
  const logInput = (data: string) => {
    if (!config.testDir) return
    inputLog.push({ t: performance.now(), data })
    clearTimeout(inputTimer)
    inputTimer = setTimeout(() => writeTestFile('input-log.json', inputLog), 300)
  }

  term.onData((data) => {
    if (FOCUS_REPORTS.has(data)) return // a refocus is not a gesture and must not take the size
    latency.data(data)
    logInput(data)
    transport.input(data)
  })
  // Binary data is legacy X10 mouse reports only; the protocol carries text, so it is not forwarded.

  // Cmd shortcuts belong to the app and never reach the shell. Paste goes through the browser's paste event (the
  // window's Edit menu), which xterm.js turns into input as a paste; the rest is handled here.
  term.attachCustomKeyEventHandler((e) => {
    const action = shortcut(e)
    if (action === null) return true
    if (e.type !== 'keydown') return false
    const zoom = (to: number) => {
      term.options.fontSize = to
      reportViewport()
    }
    const at = FONT_SIZES.indexOf(term.options.fontSize ?? FONT_DEFAULT)
    switch (action) {
      case 'clear':
        term.clear() // local only: the daemon's grid keeps its scrollback, and the next snapshot brings it back
        break
      case 'copy':
        if (term.hasSelection()) void navigator.clipboard.writeText(term.getSelection())
        break
      case 'zoomIn':
        zoom(FONT_SIZES[Math.min(FONT_SIZES.length - 1, at + 1)] ?? FONT_DEFAULT)
        break
      case 'zoomOut':
        zoom(FONT_SIZES[Math.max(0, at - 1)] ?? FONT_DEFAULT)
        break
      case 'zoomReset':
        zoom(FONT_DEFAULT)
        break
      case 'native':
        return false // the menu's key equivalent (Cmd+V, Cmd+Q...) runs; xterm.js sends nothing
    }
    e.preventDefault()
    return false
  })

  transport.onFrame((frame) => {
    if (frame.kind === 'snapshot') {
      // A snapshot redraws a fresh terminal of its own size; it carries no reset of its own.
      term.reset()
      term.resize(frame.cols, frame.rows)
      term.write(frame.bytes)
      return
    }
    const echoed = latency.frame(frame.bytes, frame.chunk)
    if (echoed) term.write(frame.bytes, echoed)
    else term.write(frame.bytes)
  })
  transport.onSize((s) => {
    size = s
    if (term.cols !== s.cols || term.rows !== s.rows) term.resize(s.cols, s.rows)
    status()
  })
  transport.onExit((code) => {
    term.write(`\r\n[process exited${code === null ? '' : ` with ${code}`}]\r\n`)
  })
  void transport.closed.then(() => {
    $('state').textContent = 'disconnected'
  })

  // The viewport: what would fit this window. Reported, never applied; only input or Fit resizes the pty.
  const measure = () => proposeViewport(term, $('viewport'))
  let viewport = measure() ?? { cols: 80, rows: 24 }
  let viewportTimer: ReturnType<typeof setTimeout> | undefined
  function reportViewport(): void {
    clearTimeout(viewportTimer)
    viewportTimer = setTimeout(() => {
      const next = measure()
      if (!next || (next.cols === viewport.cols && next.rows === viewport.rows)) return
      viewport = next
      transport.viewport(next.cols, next.rows)
      status()
    }, 100)
  }
  new ResizeObserver(reportViewport).observe($('viewport'))

  $('fit').addEventListener('click', async () => {
    const s = await transport.fit()
    if (term.cols !== s.cols || term.rows !== s.rows) term.resize(s.cols, s.rows)
    term.focus()
  })

  function status(): void {
    const owner = size.owner === null ? 'none' : size.owner === transport.connection ? 'this window' : `#${size.owner}`
    const l = latency.summary()
    const ms = (v: number | null) => (v === null ? '-' : v.toFixed(1))
    $('state').textContent =
      `${transport.label} · ${renderer} · pty ${size.cols}×${size.rows} (owner: ${owner}) · ` +
      `viewport ${viewport.cols}×${viewport.rows} · keys ${l.n} p50 ${ms(l.p50)} p99 ${ms(l.p99)} ms` +
      (l.missed ? ` · missed ${l.missed}` : '')
  }
  setInterval(status, 1000)

  const started = await transport.start(viewport)
  size = started.size
  term.resize(size.cols, size.rows)
  status()
  term.focus()
  Object.assign(window, { agentloft: { term, latency, transport, inputLog } })

  if (config.testDir) {
    const report = (extra: Record<string, unknown> = {}) =>
      writeTestFile('page-state.json', pageState(term, renderer, { transport: transport.label, size, viewport, latency: latency.summary(), ...extra }))
    report()
    setInterval(report, 2000)
    if (config.selftest) {
      synthetic = true
      const shot = async (name: string) => {
        await new Promise((r) => setTimeout(r, 300)) // a few frames, so the snapshot shows the last write
        await snapshot(`${name}-${renderer.split(' ')[0]}`).catch((e: unknown) => errors.push(`snapshot ${name}: ${String(e)}`))
      }
      await new Promise<void>((r) => term.write(visualFixture(), r))
      await shot('fixture')
      await syntheticTyping(term, config.selftest, 15)
      await shot('typed')
      await new Promise((r) => setTimeout(r, 500))
      writeTestFile('samples.json', { renderer, transport: transport.label, synthetic, ...windowState(), samples: latency.samples })
      report({ selftestDone: true })
    }
  }
}

main().catch((e: unknown) => {
  $('state').textContent = `failed: ${e instanceof Error ? e.message : String(e)}`
  console.error(e)
})
