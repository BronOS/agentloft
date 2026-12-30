// One pane's xterm.js terminal. It draws with WebGL while the page's pool lends it a context (browsers cap them at
// about 16 a page and kill the oldest past that); without one, or when the context is lost, the DOM renderer draws the
// same buffer. Keys go through the shared resolver: the terminal's own commands act here, the app's keys never reach
// the program.

import { muteQueries } from '@agentloft/sdk/mute-queries.ts'
import { applyResize, applySnapshot } from '@agentloft/sdk/xterm/apply.ts'
import { forwardInput } from '@agentloft/sdk/xterm/input.ts'
import { DRAWING } from '@agentloft/sdk/drawing.ts'
import type { TerminalCommand } from '@agentloft/sdk/commands.ts'
import { terminalKey } from '@agentloft/sdk/keymap.ts'
import { proposeViewport } from '@agentloft/sdk/xterm/viewport.ts'
import { Unicode11Addon } from '@xterm/addon-unicode11'
import { WebglAddon } from '@xterm/addon-webgl'
import { Terminal } from '@xterm/xterm'
import { copyText } from '../ui/kit.tsx'
import { where } from '../keys.ts'
import type { TerminalTheme } from '../look.ts'
import { fontFamily, fontReady } from './fonts.ts'
import type { Paths } from './links.ts'
import { pool } from './pool.ts'

export interface XtermLook {
  theme: TerminalTheme
  font: string
  size: number
  cursorBlink: boolean
}

export interface Xterm {
  snapshot(cols: number, rows: number, bytes: Uint8Array): void
  output(bytes: Uint8Array): void
  resize(cols: number, rows: number): void
  clear(): void
  /** Another terminal's screen comes now: it is drawn on a new WebGL context, so one that broke unheard goes with a tab switch. */
  renew(): void
  /** What would fit the area, in cells. */
  measure(): { cols: number; rows: number } | undefined
  /** Applies a look at once; a new font or size changes the cell size, so it settles once the font is loaded and
   * the cells re-measured (call `measure()` after it). */
  setLook(look: XtermLook): Promise<void>
  /** A person's keys, pastes and mouse reports. */
  onInput(send: (data: string) => void): void
  /** Every key event that reaches the terminal, before it acts on it. */
  onKey(cb: (e: KeyboardEvent) => void): void
  /** Text as if the person pasted it: marked as a paste where the program asks for that. */
  paste(text: string): void
  focus(): void
  blur(): void
  /** The pane is on screen: it keeps (or takes back) a WebGL context ahead of panes seen longer ago. */
  seen(): void
  dispose(): void
}

export interface XtermOptions {
  /** A text size key: the window's zoom takes it. */
  zoom(command: Extract<TerminalCommand, 'bigger' | 'smaller' | 'normal'>): void
  /** The files its text names are links; without it none is. */
  paths?: Paths
}

export function createXterm(host: HTMLElement, area: HTMLElement, look: XtermLook, opts: XtermOptions): Xterm {
  const term = new Terminal({
    allowProposedApi: true, // the unicode version switch
    macOptionIsMeta: false, // Option composes characters (dead keys); it is not Meta
    fontFamily: fontFamily(look.font),
    fontSize: look.size,
    cursorBlink: look.cursorBlink,
    theme: look.theme,
    scrollback: 1000,
  })
  term.loadAddon(new Unicode11Addon())
  term.unicode.activeVersion = '11'
  term.open(host)
  let webgl: WebglAddon | null = null
  /** The canvases the WebGL renderer made. */
  let drawnOn: HTMLCanvasElement[] = []
  /** Something was drawn since the renderer was made. */
  let used = false
  /** The context said that it was lost, and is not back. */
  let heard = false
  const drop = (lost = false) => {
    webgl?.dispose()
    webgl = null
    // Disposing the addon leaves its context alive until it is collected, and the browser counts it against its
    // limit, killing the oldest live one when it is reached: the pool's bound holds only if the context goes now.
    if (!lost) for (const c of drawnOn) c.getContext('webgl2')?.getExtension('WEBGL_lose_context')?.loseContext()
    drawnOn = []
  }
  const lease = pool.take({
    grant: () => {
      try {
        const addon = new WebglAddon()
        // Lost (the GPU reset, or the browser needed it): the DOM renderer draws the same buffer from here.
        addon.onContextLoss(() => {
          console.warn(DRAWING.fell)
          drop(true)
          lease.lost()
        })
        const before = new Set(host.querySelectorAll('canvas'))
        term.loadAddon(addon)
        drawnOn = [...host.querySelectorAll('canvas')].filter((c) => !before.has(c))
        webgl = addon
        used = false
        heard = false
        // Its own end (`drop`) is no news: the addon is another one by then, or none.
        for (const c of drawnOn) {
          c.addEventListener('webglcontextlost', () => {
            if (webgl !== addon) return
            heard = true
            console.warn(DRAWING.lost)
          })
          c.addEventListener('webglcontextrestored', () => {
            if (webgl !== addon) return
            heard = false
            console.warn(DRAWING.restored)
          })
        }
        return true
      } catch {
        console.warn(DRAWING.refused)
        // No WebGL here: the DOM renderer draws instead.
        return false
      }
    },
    revoke: () => drop(),
  })
  // The daemon answers the program's terminal queries; xterm.js's own answers would arrive twice.
  const muted = muteQueries(term)
  const keyListeners: ((e: KeyboardEvent) => void)[] = []
  // The terminal's own keys act here; the app's keys (and every ⌘/Super key) are left to the window and the browser;
  // none reaches the program.
  term.attachCustomKeyEventHandler((e) => {
    for (const l of keyListeners) l(e)
    const action = terminalKey(e, where())
    if (action === null) return true
    if (e.type !== 'keydown' || action === 'app') return false
    switch (action) {
      case 'copy':
        // Taken even without a selection: under the Ctrl presets the browser's Ctrl+Shift+C opens its inspector.
        if (term.hasSelection()) void copyText(term.getSelection())
        e.preventDefault()
        break
      case 'paste':
        // The browser's own paste event follows the key, and xterm.js reads it: the text arrives once, with no
        // clipboard permission asked.
        break
      case 'clear':
        term.clear() // local only: the next snapshot brings the scrollback back
        e.preventDefault()
        break
      default:
        // Not the page's zoom: only this window's terminals.
        opts.zoom(action)
        e.preventDefault()
    }
    return false
  })
  const subs: { dispose(): void }[] = [muted]
  let disposed = false
  const { paths } = opts
  if (paths) {
    // Not in the main chunk: a terminal shows and types without it.
    import('./links.ts').then(
      ({ linkPaths }) => void (disposed || subs.push(linkPaths(term, host, paths, where().mac))),
      () => console.warn('agentloft: the paths in terminals are no links, their part did not load'),
    )
  }
  /** The person's cursor-blink setting, which each snapshot starts from. */
  let blink = look.cursorBlink
  return {
    snapshot: (cols, rows, bytes) => {
      used = true
      applySnapshot(term, cols, rows, bytes, blink)
    },
    output: (bytes) => term.write(bytes),
    resize: (cols, rows) => applyResize(term, cols, rows),
    clear: () => term.reset(),
    renew: () => {
      if (!used || !lease.held) return
      if (!heard && drawnOn.some((c) => c.getContext('webgl2')?.isContextLost())) console.warn(DRAWING.unheard)
      lease.renew()
    },
    measure: () => proposeViewport(term, area),
    setLook: async (l) => {
      term.options.theme = l.theme
      term.options.cursorBlink = l.cursorBlink
      blink = l.cursorBlink
      const family = fontFamily(l.font)
      if (term.options.fontFamily === family && term.options.fontSize === l.size) return
      // Measured before the font is ready, the cells would keep the fallback's width.
      await fontReady(l.size, family)
      if (disposed) return
      term.options.fontFamily = family
      term.options.fontSize = l.size
      // xterm measures the new cell on the option change and draws with it on the next frame.
      await new Promise((r) => requestAnimationFrame(r))
    },
    onInput: (send) => void subs.push(forwardInput(term, send)),
    onKey: (cb) => void keyListeners.push(cb),
    paste: (text) => term.paste(text),
    focus: () => {
      term.focus()
      lease.seen()
    },
    blur: () => term.blur(),
    seen: () => lease.seen(),
    dispose: () => {
      disposed = true
      for (const s of subs) s.dispose()
      // The context goes back to the pool first, so the next pane can take it.
      lease.release()
      term.dispose()
    },
  }
}
