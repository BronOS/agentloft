// What xterm.js produces that goes to the program as the person's input. `onData` carries keys, pastes and mouse
// reports in the SGR and UTF-8 encodings; `onBinary` carries mouse reports in xterm's default (X10) encoding, which a
// program gets when it turns mouse tracking on without asking for SGR (macOS's vim does). Both are a person's
// gestures. Focus reports are not: a refocus must not take the size, so they are dropped.
//
// The protocol's input is text: a default-encoding report past column or row 95 (bytes above 127) reaches the
// program UTF-8 encoded, as in xterm's UTF-8 mouse mode, not as raw bytes.

import type { IDisposable, Terminal } from '@xterm/xterm'

const FOCUS_REPORTS = new Set(['\x1b[I', '\x1b[O'])

export function forwardInput(term: Pick<Terminal, 'onData' | 'onBinary'>, send: (data: string) => void): IDisposable {
  const subs = [
    term.onData((data) => {
      if (!FOCUS_REPORTS.has(data)) send(data)
    }),
    term.onBinary((data) => send(data)),
  ]
  return { dispose: () => subs.forEach((s) => s.dispose()) }
}
