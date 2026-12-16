// The one xterm.js terminal of the page, reused for whichever tab is shown, with one WebGL context (browsers cap
// them at about 16 a page). WebGL draws where it can; the DOM renderer takes over when it cannot or loses its context.

import { muteQueries } from '@agentloft/sdk/mute-queries.ts'
import { applyResize, applySnapshot } from '@agentloft/sdk/xterm/apply.ts'
import { forwardInput } from '@agentloft/sdk/xterm/input.ts'
import { shortcut } from '@agentloft/sdk/xterm/keys.ts'
import { proposeViewport } from '@agentloft/sdk/xterm/viewport.ts'
import { Unicode11Addon } from '@xterm/addon-unicode11'
import { WebglAddon } from '@xterm/addon-webgl'
import { Terminal } from '@xterm/xterm'
import type { TerminalTheme } from '../look.ts'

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
  /** What would fit the area, in cells. */
  measure(): { cols: number; rows: number } | undefined
  setLook(look: XtermLook): void
  /** A person's keys, pastes and mouse reports. */
  onInput(send: (data: string) => void): void
  focus(): void
  dispose(): void
}

/** A font name as a CSS family list, with fallbacks; a name with odd characters is dropped rather than quoted. */
export function fontFamily(name: string): string {
  const fallback = 'ui-monospace, Menlo, Monaco, monospace'
  return /^[\w .-]{1,64}$/.test(name) ? `"${name}", ${fallback}` : fallback
}

export function createXterm(host: HTMLElement, area: HTMLElement, look: XtermLook): Xterm {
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
  try {
    const webgl = new WebglAddon()
    webgl.onContextLoss(() => webgl.dispose())
    term.loadAddon(webgl)
  } catch {
    // The DOM renderer draws instead.
  }
  // The daemon answers the program's terminal queries; xterm.js's own answers would arrive twice.
  const muted = muteQueries(term)
  // Cmd keys belong to the page: copy and clear are handled here, the rest (paste, the browser's own) go to the
  // browser; none reaches the program.
  term.attachCustomKeyEventHandler((e) => {
    const action = shortcut(e)
    if (action === null) return true
    if (e.type !== 'keydown') return false
    if (action === 'copy' && term.hasSelection()) {
      void navigator.clipboard.writeText(term.getSelection()).catch(() => {})
      e.preventDefault()
    } else if (action === 'clear') {
      term.clear() // local only: the next snapshot brings the scrollback back
      e.preventDefault()
    }
    return false
  })
  const subs: { dispose(): void }[] = [muted]
  return {
    snapshot: (cols, rows, bytes) => applySnapshot(term, cols, rows, bytes),
    output: (bytes) => term.write(bytes),
    resize: (cols, rows) => applyResize(term, cols, rows),
    clear: () => term.reset(),
    measure: () => proposeViewport(term, area),
    setLook: (l) => {
      term.options.theme = l.theme
      term.options.fontFamily = fontFamily(l.font)
      term.options.fontSize = l.size
      term.options.cursorBlink = l.cursorBlink
    },
    onInput: (send) => void subs.push(forwardInput(term, send)),
    focus: () => term.focus(),
    dispose: () => {
      for (const s of subs) s.dispose()
      term.dispose()
    },
  }
}
