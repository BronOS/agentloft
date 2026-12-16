// The spike's page: one xterm.js terminal, wired to the daemon (or the local echo stub), with the keyboard rules
// and the latency instrumentation. It renders at the pty's size, not the window's: a client that does not own the
// size shows the terminal clipped or padded, and Fit takes the size.

import '@xterm/xterm/css/xterm.css'
import './style.css'
import { invoke } from '@tauri-apps/api/core'
import { Terminal } from '@xterm/xterm'
import { Unicode11Addon } from '@xterm/addon-unicode11'
import { WebglAddon } from '@xterm/addon-webgl'
import { loadConfig, snapshot, writeTestFile, type Config } from './config.ts'
import { applyResize, applySnapshot } from '@agentloft/sdk/xterm/apply.ts'
import { forwardInput } from '@agentloft/sdk/xterm/input.ts'
import { shortcut } from '@agentloft/sdk/xterm/keys.ts'
import { Latency } from './latency.ts'
import { muteQueries } from '@agentloft/sdk/mute-queries.ts'
import { errors, pageState, syntheticTyping, traceInput, visualFixture } from './selftest.ts'
import { EchoStub } from './stub.ts'
import { proposeViewport } from '@agentloft/sdk/xterm/viewport.ts'
import type { Size, Transport } from './transport.ts'

const FONT_SIZES = [9, 10, 11, 12, 13, 14, 16, 18, 20, 24, 28, 32]
const FONT_DEFAULT = 13

// Written with every samples file: a run in a hidden or unfocused window is throttled and does not count.
const windowState = () => ({ visible: document.visibilityState === 'visible', focused: document.hasFocus() })

/** The self-test's screen text from before its reload, kept across it. */
const BEFORE_RELOAD = 'agentloft.selftest.before-reload'

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T

async function connect(config: Config): Promise<Transport> {
  if (!config.url) return new EchoStub()
  if (!config.token) throw new Error('AGENTLOFT_URL is set but AGENTLOFT_TOKEN is not')
  const [{ Client }, { DaemonTransport }] = await Promise.all([import('@agentloft/sdk/client.ts'), import('./daemon.ts')])
  return new DaemonTransport(await Client.connect(config.url, config.token), config)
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
  let disconnected = false
  /** A problem to show in the status bar instead of the usual line, until it clears. */
  let trouble: string | null = null
  let size: Size = { cols: term.cols, rows: term.rows, owner: null }

  // Latency: the keydown is seen in the capture phase, before xterm.js handles it.
  const latency = new Latency((samples) => {
    if (config.testDir) writeTestFile('samples.json', { renderer, transport: transport.label, synthetic, ...windowState(), samples })
  })
  $('term').addEventListener('keydown', (e) => latency.keydown(e), { capture: true })
  term.onRender(() => latency.render())

  // Every payload sent as the person's input, kept in test mode so the shortcut checks can assert on it.
  const inputLog: { t: number; data: string }[] = []
  // Test mode: what WebKit dispatched to the terminal's textarea, beside what reached the program (`input-log`).
  const trace = config.testDir ? traceInput(term.textarea!) : []
  let inputTimer: ReturnType<typeof setTimeout> | undefined
  const writeInput = () => {
    writeTestFile('input-log.json', inputLog)
    writeTestFile('events.json', trace)
  }
  const logInput = (data: string) => {
    if (!config.testDir) return
    inputLog.push({ t: performance.now(), data })
    clearTimeout(inputTimer)
    inputTimer = setTimeout(writeInput, 300)
  }

  // Keys, pastes and mouse reports (both encodings) go to the program; focus reports are dropped.
  forwardInput(term, (data) => {
    latency.data(data)
    logInput(data)
    transport.input(data)
  })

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
      // A snapshot redraws a fresh terminal of its own size (it carries no reset of its own), after any output
      // still waiting to be parsed.
      applySnapshot(term, frame.cols, frame.rows, frame.bytes)
      return
    }
    const echoed = latency.frame(frame.bytes, frame.chunk)
    if (echoed) term.write(frame.bytes, echoed)
    else term.write(frame.bytes)
  })
  transport.onSize((s) => {
    size = s
    applyResize(term, s.cols, s.rows)
    status()
  })
  transport.onTrouble?.((message) => {
    trouble = message
    status()
  })
  transport.onExit((code) => {
    term.write(`\r\n[process exited${code === null ? '' : ` with ${code}`}]\r\n`)
  })
  // A lost connection reloads the page, which attaches to the same terminal again and redraws from its snapshot.
  void transport.closed.then(() => {
    disconnected = true
    status()
    setTimeout(() => location.reload(), 1500)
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
    try {
      const s = await transport.fit()
      applyResize(term, s.cols, s.rows)
      trouble = null
    } catch (e) {
      trouble = `Fit failed: ${e instanceof Error ? e.message : String(e)}`
    }
    status()
    term.focus()
  })

  function status(): void {
    if (disconnected) {
      $('state').textContent = `${transport.label} · disconnected: reconnecting…`
      return
    }
    if (trouble) {
      $('state').textContent = `${transport.label} · ${trouble}`
      return
    }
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
  applyResize(term, size.cols, size.rows)
  status()
  term.focus()
  Object.assign(window, { agentloft: { term, latency, transport, inputLog } })

  if (config.testDir) {
    // Results added by the self-test stay in every later report (the periodic one included).
    const results: Record<string, unknown> = {}
    const report = (extra: Record<string, unknown> = {}) => {
      Object.assign(results, extra)
      writeTestFile('page-state.json', pageState(term, renderer, { transport: transport.label, pressAndHold: config.pressAndHold, size, viewport, latency: latency.summary(), ...results }))
    }
    report()
    setInterval(report, 2000)
    if (config.synth) {
      // Key events made by the app itself go through AppKit's text input and WebKit as typed keys; the trace shows
      // what WebKit dispatched, the input log what reached the program.
      await new Promise((r) => setTimeout(r, 500))
      await invoke('synth_keys', { scenario: config.synth }).catch((e: unknown) => errors.push(`synth: ${String(e)}`))
      await new Promise((r) => setTimeout(r, 500))
      writeInput()
      report({ synthDone: true, focused: document.hasFocus() })
      return
    }
    if (config.selftest) {
      synthetic = true
      const delay = (ms: number) => new Promise((r) => setTimeout(r, ms))
      const shot = async (name: string) => {
        await delay(300) // a few frames, so the snapshot shows the last write
        await snapshot(`${name}-${renderer.split(' ')[0]}`).catch((e: unknown) => errors.push(`snapshot ${name}: ${String(e)}`))
      }
      const screen = () => pageState(term, renderer, {}).term.lines
      // Against the daemon the self-test ends with a reload: the page must attach to the same terminal again and
      // redraw the same screen from the snapshot.
      const before = sessionStorage.getItem(BEFORE_RELOAD)
      if (before !== null) {
        sessionStorage.removeItem(BEFORE_RELOAD)
        await delay(1000)
        await shot('reloaded')
        const after = screen()
        report({ selftestDone: true, reload: { sameScreen: JSON.stringify(after) === before, before: JSON.parse(before), after } })
        return
      }
      if (transport.label === 'echo stub') {
        await new Promise<void>((r) => term.write(visualFixture(), r)) // the renderers' check; the stub has no grid
        await shot('fixture')
      }
      await syntheticTyping(term, config.selftest, 15)
      await shot('typed')
      await delay(500)
      writeTestFile('samples.json', { renderer, transport: transport.label, synthetic, ...windowState(), samples: latency.samples })
      if (transport.label === 'daemon') {
        sessionStorage.setItem(BEFORE_RELOAD, JSON.stringify(screen()))
        await delay(300) // let the samples file be written
        location.reload()
        return
      }
      report({ selftestDone: true })
    }
  }
}

main().catch((e: unknown) => {
  $('state').textContent = `failed: ${e instanceof Error ? e.message : String(e)}`
  console.error(e)
})
