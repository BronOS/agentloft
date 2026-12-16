// What would fit the window: the terminal area's size in cells. The fit addon measures the terminal's own parent,
// which here is sized by the pty (the terminal is clipped or padded, never stretched), so this measures the window's
// area instead, with the fit addon's rule. It reads xterm.js's cell size from an internal field; the xterm.js
// version is pinned exactly, and a missing field makes this return nothing rather than a wrong size.

/** The part of xterm.js's `Terminal` this needs. Structural, so the SDK needs no xterm.js dependency of its own. */
export interface Measurable {
  readonly options: { readonly scrollback?: number | undefined; readonly overviewRuler?: { readonly width?: number | undefined } | undefined }
}

type Internals = { _core?: { _renderService?: { dimensions?: { css?: { cell?: { width: number; height: number } } } } } }

/** The scroll bar's width the fit addon assumes when there is scrollback. */
const SCROLLBAR = 14

export function proposeViewport(term: Measurable, area: Pick<HTMLElement, 'clientWidth' | 'clientHeight'>): { cols: number; rows: number } | undefined {
  const cell = (term as unknown as Internals)._core?._renderService?.dimensions?.css?.cell
  if (!cell || cell.width === 0 || cell.height === 0) return undefined
  const scrollbar = term.options.scrollback === 0 ? 0 : (term.options.overviewRuler?.width ?? SCROLLBAR)
  return {
    cols: Math.max(2, Math.floor((area.clientWidth - scrollbar) / cell.width)),
    rows: Math.max(1, Math.floor(area.clientHeight / cell.height)),
  }
}
