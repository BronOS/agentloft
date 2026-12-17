// What the test page watches inside itself: WebGL contexts made and lost (getContext is wrapped before any xterm.js
// view exists), every xterm.js view and the pane it sits in (to read what it holds), each terminal's attach (the
// session's client is wrapped: its first snapshot frame, then two frames later, drawn), the bytes each terminal
// received, frame rate and long tasks. The spec and the measuring script read it all through `window.harness`.
// Nothing here ships.

import type { Client } from '@agentloft/sdk/client.ts'
import { Terminal } from '@xterm/xterm'

export interface Gl {
  canvas: HTMLCanvasElement
  createdAt: number
  lostAt: number | null
}

export const gl: Gl[] = []
let glRenderer: string | null = null
/** The most WebGL contexts alive at once on this page: made, not lost, and on screen. */
let glPeak = 0
const glLive = () => gl.filter((g) => g.lostAt === null && g.canvas.isConnected).length

const getContext = HTMLCanvasElement.prototype.getContext
// The wrapper keeps the original's overloads for callers; only WebGL contexts are recorded.
HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, type: string, options?: unknown) {
  const ctx = (getContext as (t: string, o?: unknown) => RenderingContext | null).call(this, type, options)
  if ((type === 'webgl2' || type === 'webgl') && ctx && !gl.some((g) => g.canvas === this)) {
    const rec: Gl = { canvas: this, createdAt: performance.now(), lostAt: null }
    gl.push(rec)
    this.addEventListener('webglcontextlost', () => (rec.lostAt = performance.now()))
    this.addEventListener('webglcontextrestored', () => (rec.lostAt = null))
    // Counted when made, before xterm.js puts the canvas on the page.
    glPeak = Math.max(glPeak, glLive() + (this.isConnected ? 0 : 1))
    if (glRenderer === null) {
      const c = ctx as WebGL2RenderingContext
      const info = c.getExtension('WEBGL_debug_renderer_info')
      glRenderer = info ? String(c.getParameter(info.UNMASKED_RENDERER_WEBGL)) : String(c.getParameter(c.RENDERER))
    }
  }
  return ctx
} as typeof HTMLCanvasElement.prototype.getContext

/** Every xterm.js view open on the page, by the element it was opened in. */
const views = new Map<HTMLElement, Terminal>()
const open = Terminal.prototype.open
Terminal.prototype.open = function (this: Terminal, parent: HTMLElement) {
  open.call(this, parent)
  views.set(parent, this)
  const dispose = this.dispose.bind(this)
  this.dispose = () => {
    if (views.get(parent) === this) views.delete(parent)
    dispose()
  }
}

/** The pane that shows `terminal`, if one does. */
export const paneOf = (terminal: number) => document.querySelector<HTMLElement>(`.pane[data-terminal="${terminal}"]`)

/** The xterm.js view showing `terminal` now. */
export function viewOf(terminal: number): Terminal | null {
  const pane = paneOf(terminal)
  if (!pane) return null
  for (const [host, view] of views) if (pane.contains(host)) return view
  return null
}

/** What `terminal`'s view holds, scrollback and screen, one line each (wrapped rows joined); null: no view. */
export function textOf(terminal: number): string | null {
  const view = viewOf(terminal)
  if (!view) return null
  const b = view.buffer.active
  const lines: string[] = []
  for (let i = 0; i < b.length; i++) {
    const line = b.getLine(i)
    const text = line?.translateToString(true) ?? ''
    // A row the terminal wrapped onto is the same line.
    if (line?.isWrapped && lines.length) lines[lines.length - 1] += text
    else lines.push(text)
  }
  return lines.join('\n').trimEnd()
}

/** What the DOM renderer draws for `terminal` (its rows' text); null when it does not draw it. */
export function domTextOf(terminal: number): string | null {
  const rows = paneOf(terminal)?.querySelectorAll('.xterm-rows > div')
  if (!rows?.length) return null
  return [...rows].map((r) => r.textContent ?? '').join('\n')
}

/** Loses the WebGL context `terminal` draws with, as a GPU reset would; false when it has none. */
export function loseContext(terminal: number): boolean {
  const pane = paneOf(terminal)
  const rec = gl.find((g) => g.lostAt === null && g.canvas.isConnected && pane?.contains(g.canvas))
  if (!rec) return false
  const ctx = rec.canvas.getContext('webgl2') ?? rec.canvas.getContext('webgl')
  const ext = ctx?.getExtension('WEBGL_lose_context')
  if (!ext) return false
  ext.loseContext()
  return true
}

export interface Term {
  /** When its view was mounted (performance.now()). */
  mountAt?: number
  attachCallAt?: number
  attachDoneAt?: number
  snapshotAt?: number
  drawnAt?: number
  /** The snapshot showed a prompt. */
  prompt?: boolean
  bytes: number
  /** The last few KiB of output, as text, for the typing check. */
  tail: string
}

export const terms = new Map<number, Term>()
export const term = (t: number): Term => {
  let x = terms.get(t)
  if (!x) terms.set(t, (x = { bytes: 0, tail: '' }))
  return x
}

const text = new TextDecoder()
/** CSI sequences, stripped before the prompt is looked for. */
const CSI = new RegExp(String.raw`\x1b\[[0-9;?]*[A-Za-z]`, 'g')
const TAIL = 8192

/** Watches one live client: its frames and its attach calls. */
export function probe(client: Client): Client {
  client.onFrame((f) => {
    const x = term(f.terminal)
    x.bytes += f.bytes.length
    x.tail = (x.tail + text.decode(f.bytes, { stream: false })).slice(-TAIL)
    if (f.kind === 'snapshot' && x.snapshotAt === undefined) {
      x.snapshotAt = performance.now()
      x.prompt = /[$#] ?$/m.test(text.decode(f.bytes).replace(CSI, '').trimEnd())
      // xterm.js parses the write, then draws on the next animation frame: the second frame after it has the screen.
      requestAnimationFrame(() => requestAnimationFrame(() => (x.drawnAt = performance.now())))
    }
  })
  const call = client.call.bind(client)
  client.call = ((method: string, params: { terminal?: number }) => {
    const at = performance.now()
    const p = (call as (m: string, p: unknown) => Promise<unknown>)(method, params)
    if (method === 'terminal.attach' && params.terminal !== undefined) {
      const x = term(params.terminal)
      x.attachCallAt ??= at
      void p.then(() => (x.attachDoneAt ??= performance.now()), () => {})
    }
    return p
  }) as Client['call']
  return client
}

// Frames per second over the last second, and long tasks, all the time (cheap).
let frames: number[] = []
const tick = (now: number) => {
  frames.push(now)
  while (frames.length && frames[0]! < now - 1000) frames.shift()
  requestAnimationFrame(tick)
}
requestAnimationFrame(tick)
export const fps = () => frames.length
export const longTasks: { start: number; duration: number }[] = []
try {
  new PerformanceObserver((l) => {
    for (const e of l.getEntries()) longTasks.push({ start: e.startTime, duration: e.duration })
  }).observe({ type: 'longtask', buffered: true })
} catch {
  // No long task timing here.
}
export const resetFrames = () => (frames = [])

export function glReport() {
  return { created: gl.length, live: glLive(), peak: glPeak, lost: gl.filter((g) => g.lostAt !== null).length, renderer: glRenderer }
}

/** Which renderer a terminal's pane draws with now: a live WebGL canvas in it, or the DOM renderer. */
export function rendererOf(terminal: number): 'webgl' | 'dom' | 'none' {
  const pane = document.querySelector(`.pane[data-terminal="${terminal}"]`)
  if (!pane) return 'none'
  const live = gl.some((g) => g.lostAt === null && g.canvas.isConnected && pane.contains(g.canvas))
  if (live) return 'webgl'
  return pane.querySelector('.xterm-rows') ? 'dom' : 'none'
}
