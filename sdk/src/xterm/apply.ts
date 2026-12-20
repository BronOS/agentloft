// Snapshots and resizes go through xterm.js's write queue. `term.write` only queues bytes; `reset` and `resize` act at
// once. Called directly, they would act before output that is still waiting to be parsed: that output would then be
// parsed after the reset (drawing under the snapshot, in whatever mode it switched on) or reflowed at the new size.
// Queued behind it with an empty write's callback, they act exactly between the output before and the bytes after.

/** The part of xterm.js's `Terminal` this needs (the browser and headless builds both have it). Structural, so the
 * SDK needs no xterm.js dependency of its own. */
export interface Writable {
  write(data: string | Uint8Array, callback?: () => void): void
  reset(): void
  resize(columns: number, rows: number): void
  readonly cols: number
  readonly rows: number
  /** The cursor-blink option, which `?12` sets and a reset keeps. */
  readonly options?: { cursorBlink?: boolean }
}

const CAN = new Uint8Array([0x18])

/** Draws a snapshot: a fresh terminal of the snapshot's size, then its bytes, after everything already written.
 * `cursorBlink` is the person's setting: the fresh terminal takes it back, since a reset keeps the option an earlier
 * run's `?12` set; the snapshot carries `?12` only once its program set it, and then that wins. */
export function applySnapshot(term: Writable, cols: number, rows: number, bytes: Uint8Array, cursorBlink?: boolean): void {
  // Output may end inside an escape sequence, and reset() does not reset the parser: CAN ends any sequence (an
  // unfinished OSC is dropped, not applied), so the snapshot's first bytes are read as text. Outside a sequence CAN
  // does nothing.
  term.write(CAN, () => {
    term.reset()
    if (cursorBlink !== undefined && term.options) term.options.cursorBlink = cursorBlink
    term.resize(cols, rows)
  })
  term.write(bytes)
}

/** Resizes after everything already written has been parsed at the old size. */
export function applyResize(term: Writable, cols: number, rows: number): void {
  term.write('', () => {
    if (term.cols !== cols || term.rows !== rows) term.resize(cols, rows)
  })
}
