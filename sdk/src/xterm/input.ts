// What xterm.js produces that goes to the program as the person's input. `onData` carries keys, pastes and mouse
// reports in the SGR and UTF-8 encodings; `onBinary` carries mouse reports in xterm's default (X10) encoding, which a
// program gets when it turns mouse tracking on without asking for SGR (macOS's vim does). Both are a person's
// gestures. Focus reports are not: a refocus must not take the size, so they are dropped.
//
// The protocol's input is text, written to the pty as UTF-8. A default-encoding report past column or row 95 carries
// bytes 128-255, which would reach the program as two UTF-8 bytes each and be read as other input (a click at column
// 100 in vim could type a key). Such a report is dropped; SGR mouse reports have no limit.

/** The part of xterm.js's `Terminal` this needs. Structural, so the SDK needs no xterm.js dependency of its own. */
export interface Disposable {
  dispose(): void
}
export interface InputSource {
  onData(listener: (data: string) => void): Disposable
  onBinary(listener: (data: string) => void): Disposable
}

const FOCUS_REPORTS = new Set(['\x1b[I', '\x1b[O'])

export function forwardInput(term: InputSource, send: (data: string) => void): Disposable {
  const subs = [
    term.onData((data) => {
      if (!FOCUS_REPORTS.has(data)) send(data)
    }),
    term.onBinary((data) => {
      if (!/[^\x00-\x7f]/.test(data)) send(data)
    }),
  ]
  return { dispose: () => subs.forEach((s) => s.dispose()) }
}
