// Clients never answer the program's terminal queries: the daemon does, from its own grid. A client's answer would
// reach the program as typing (the daemon cannot tell `ESC[1;2R` the cursor report from Shift+F3), answer twice, and
// take the size. So every xterm.js a client draws with is muted here: each query xterm.js would answer is swallowed
// before its handler runs. The daemon answers DA1, DA2, DSR 5 and 6, DECXCPR, DECRQM, DECRQSS (the pen, the cursor
// style, DECSCA, DECSCL and the scroll region) and the OSC 10/11/12 colour queries, a query part among settings
// included. OSC 4 palette queries are swallowed and not answered.

/** The part of xterm.js's `Terminal.parser` this needs (the browser and headless builds both have it). */
export interface QueryParser {
  registerCsiHandler(
    id: { prefix?: string; intermediates?: string; final: string },
    callback: (params: (number | number[])[]) => boolean | Promise<boolean>,
  ): { dispose(): void }
  registerDcsHandler(
    id: { prefix?: string; intermediates?: string; final: string },
    callback: (data: string, params: (number | number[])[]) => boolean | Promise<boolean>,
  ): { dispose(): void }
  registerOscHandler(ident: number, callback: (data: string) => boolean | Promise<boolean>): { dispose(): void }
}

const first = (params: (number | number[])[]): number => {
  const p = params[0]
  return typeof p === 'number' ? p : (p?.[0] ?? 0)
}

/** Swallows, in `term`, every query xterm.js would answer. Returns a handle that unmutes. */
export function muteQueries(term: { parser: QueryParser }): { dispose(): void } {
  const p = term.parser
  const handles = [
    // DA1 (`CSI c`, `CSI 0 c`) and DA2 (`CSI > c`).
    p.registerCsiHandler({ final: 'c' }, (params) => first(params) === 0),
    p.registerCsiHandler({ prefix: '>', final: 'c' }, () => true),
    // DSR 5 (status) and 6 (cursor position); DECXCPR (`CSI ? 6 n`).
    p.registerCsiHandler({ final: 'n' }, (params) => first(params) === 5 || first(params) === 6),
    p.registerCsiHandler({ prefix: '?', final: 'n' }, (params) => first(params) === 6),
    // DECRQM, ANSI and private modes.
    p.registerCsiHandler({ intermediates: '$', final: 'p' }, () => true),
    p.registerCsiHandler({ prefix: '?', intermediates: '$', final: 'p' }, () => true),
    // DECRQSS.
    p.registerDcsHandler({ intermediates: '$', final: 'q' }, () => true),
    // The colour queries. The parts of `OSC 10`, `11` or `12` go to the slots from its number on, up to 12 (the cursor
    // colour), as in xterm.js: `OSC 10 ; red ; ?` sets the foreground and asks the background. A sequence that asks any
    // slot is swallowed whole, its settings with it; the daemon answers exactly these, one reply per slot asked.
    ...[10, 11, 12].map((ident) =>
      p.registerOscHandler(ident, (data) => data.split(';').slice(0, 13 - ident).some((part) => part === '?')),
    ),
    // Palette queries (`OSC 4 ; n ; ?`), which the browser's xterm.js answers and the daemon does not. Pairs of index
    // and colour: one query among them swallows the whole sequence, so a setting sent with a query is lost.
    p.registerOscHandler(4, (data) => data.split(';').some((part, i) => i % 2 === 1 && part === '?')),
  ]
  return { dispose: () => handles.forEach((h) => h.dispose()) }
}
