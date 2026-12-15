// Whether two xterm.js terminals show the same thing: the fidelity harness's oracle, also used by the viewer tests and
// QA. It reads cells through the public buffer API and, for the state xterm.js does not expose (cursor visibility,
// mouse encoding, scroll region, charsets, saved cursor, the current pen, cursor style, underline styles), a few internal fields of the exact
// xterm.js version pinned in package.json. A pinned field that disappears throws: an upgrade must look again.
//
// Blank cells are compared by what shows: an erased cell and a written space are the same unless a background, inverse,
// underline, strikethrough or overline makes them differ (no grid keeps the difference, and nothing draws it).

import type { Terminal } from '@xterm/headless'

/** The differences between `a` and `b`, at most `limit` of them; empty when they match. */
export function compareTerminals(a: Terminal, b: Terminal, limit = 10): string[] {
  const diffs: string[] = []
  const check = (what: string, x: unknown, y: unknown): void => {
    const sx = JSON.stringify(x)
    const sy = JSON.stringify(y)
    if (sx !== sy && diffs.length < limit) diffs.push(`${what}: ${sx} != ${sy}`)
  }
  check('size', [a.cols, a.rows], [b.cols, b.rows])
  check('active buffer', a.buffer.active.type, b.buffer.active.type)
  check('cursor', [a.buffer.active.cursorX, a.buffer.active.cursorY], [b.buffer.active.cursorX, b.buffer.active.cursorY])
  check('modes', a.modes, b.modes)
  const ia = internals(a)
  const ib = internals(b)
  for (const key of Object.keys(ia) as (keyof Internals)[]) check(key, ia[key], ib[key])
  const cols = Math.min(a.cols, b.cols)
  const full = a.buffer.normal.length >= a.rows + (a.options.scrollback ?? 1000)
  compareBuffer('normal', a.buffer.normal, b.buffer.normal, cols, full, check)
  if (a.buffer.active.type === 'alternate') compareBuffer('alternate', a.buffer.alternate, b.buffer.alternate, cols, true, check)
  return diffs
}

type Buffer = Terminal['buffer']['normal']

function compareBuffer(
  name: string,
  a: Buffer,
  b: Buffer,
  cols: number,
  firstMayContinue: boolean,
  check: (what: string, x: unknown, y: unknown) => void,
): void {
  check(`${name} lines`, a.length, b.length)
  check(`${name} scrollback`, a.baseY, b.baseY)
  const cellA = a.getNullCell()
  const cellB = b.getNullCell()
  for (let y = 0; y < Math.min(a.length, b.length); y++) {
    const la = a.getLine(y)
    const lb = b.getLine(y)
    if (!la || !lb) continue
    // The first line of a buffer that dropped lines off its top may continue a dropped one: xterm.js keeps that flag,
    // no grid can know it (the line it points to is gone), and nothing shows it.
    if (y > 0 || !firstMayContinue) check(`${name} line ${y} wrapped`, la.isWrapped, lb.isWrapped)
    // xterm.js keeps a line's cells past the width after a shrink (for a later reflow); only the width shows.
    for (let x = 0; x < cols; x++) {
      const ca = la.getCell(x, cellA)
      const cb = lb.getCell(x, cellB)
      const da = ca ? describeCell(ca) : 'none'
      const db = cb ? describeCell(cb) : 'none'
      if (da !== db) {
        check(`${name} cell ${y},${x} (line ${JSON.stringify(la.translateToString(true))})`, da, db)
        break // one difference per line is enough to read
      }
    }
  }
}

type Cell = NonNullable<ReturnType<NonNullable<ReturnType<Buffer['getLine']>>['getCell']>>

function describeCell(c: Cell): string {
  const chars = c.getChars()
  const blank = chars === '' || chars === ' '
  const bg = `${c.getBgColorMode()}:${c.getBgColor()}`
  // An underline's style and colour (pinned internals: the public API says only whether there is one).
  const underline = c.isUnderline()
    ? `:${String(pinned(c, 'extended.underlineStyle'))}:${colour(pinned(c, 'extended.underlineColor') as number)}`
    : ''
  const lines = [c.isInverse(), c.isUnderline(), c.isStrikethrough(), c.isOverline()].map(Number).join('') + underline
  if (blank && c.getWidth() === 1) return `blank bg=${bg} lines=${lines}`
  const fg = `${c.getFgColorMode()}:${c.getFgColor()}`
  const attrs = [c.isBold(), c.isDim(), c.isItalic(), c.isBlink(), c.isInvisible()].map(Number).join('')
  return `${JSON.stringify(chars)} w=${c.getWidth()} fg=${fg} bg=${bg} attrs=${attrs} lines=${lines}`
}

interface Internals {
  cursorHidden: unknown
  mouse: unknown
  scrollRegion: unknown
  normalScrollRegion: unknown
  insertMode: unknown
  synchronizedOutput: unknown
  charset: unknown
  savedCursor: unknown
  pen: unknown
  cursorStyle: unknown
  charsets: unknown
}

/**
 * Reads a pinned internal field; throws when it is gone. With `unset`, the last field may be absent (xterm.js leaves
 * some unset until first used): its object must still be there.
 */
function pinned(root: unknown, path: string, unset = false): unknown {
  let v: unknown = root
  const keys = path.split('.')
  for (const [i, key] of keys.entries()) {
    if (v === null || typeof v !== 'object') throw new Error(`pinned xterm.js field missing: ${path}`)
    if (!(key in v) && !(unset && i === keys.length - 1)) throw new Error(`pinned xterm.js field missing: ${path}`)
    v = (v as Record<string, unknown>)[key]
  }
  return v
}

function attrs(data: unknown): unknown {
  return {
    fg: colour(pinned(data, 'fg') as number),
    bg: colour(pinned(data, 'bg') as number),
    underlineStyle: pinned(data, 'extended.underlineStyle'),
    underlineColor: colour(pinned(data, 'extended.underlineColor') as number),
  }
}

/**
 * An attribute word with only the colour bits its colour mode reads. xterm.js can leave stale bits in the rest when a
 * colour sequence is cut between two writes; they show nowhere.
 */
function colour(word: number): number {
  const mode = word & 0x3000000
  const used = mode === 0x3000000 ? 0xffffff : mode ? 0xff : 0
  return ((word & 0xff000000) | (word & used)) >>> 0
}

function internals(t: Terminal): Internals {
  const core = pinned(t, '_core')
  const buffer = pinned(core, '_bufferService.buffer')
  const normal = pinned(core, '_bufferService.buffers.normal')
  return {
    cursorHidden: pinned(core, 'coreService.isCursorHidden'),
    mouse: [pinned(core, 'coreMouseService.activeProtocol'), pinned(core, 'coreMouseService.activeEncoding')],
    scrollRegion: [pinned(buffer, 'scrollTop'), pinned(buffer, 'scrollBottom')],
    normalScrollRegion: [pinned(normal, 'scrollTop'), pinned(normal, 'scrollBottom')],
    insertMode: pinned(core, 'coreService.modes.insertMode'),
    synchronizedOutput: pinned(core, 'coreService.decPrivateModes.synchronizedOutput'),
    charset: [pinned(core, '_charsetService.glevel'), JSON.stringify(pinned(core, '_charsetService.charset', true) ?? null)],
    // The saved row as DECRC uses it: xterm.js keeps it in buffer lines (so it moves up as lines scroll into the
    // scrollback) and restores at the top at least. A row that scrolled off the top restores at the top either way.
    savedCursor: [
      pinned(buffer, 'savedX'),
      Math.max((pinned(buffer, 'savedY') as number) - (pinned(buffer, 'ybase') as number), 0),
      attrs(pinned(buffer, 'savedCurAttrData')),
      JSON.stringify(pinned(buffer, 'savedCharset', true) ?? null),
    ],
    pen: attrs(pinned(core, '_inputHandler._curAttrData')),
    // DECSCUSR's shape and blink, and `?12`.
    cursorStyle: [
      pinned(core, 'coreService.decPrivateModes.cursorStyle', true) ?? null,
      pinned(core, 'coreService.decPrivateModes.cursorBlink', true) ?? null,
      pinned(core, 'optionsService.options.cursorBlink'),
    ],
    // G0 to G3, not only the one in use; one never set and one set to ASCII are the same.
    charsets: JSON.stringify(trimNulls(Array.from(pinned(core, '_charsetService._charsets') as unknown[], (c) => c ?? null))),
  }
}

function trimNulls(list: unknown[]): unknown[] {
  let end = list.length
  while (end > 0 && list[end - 1] === null) end--
  return list.slice(0, end)
}
