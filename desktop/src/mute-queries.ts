// Stand-in for the sdk's `muteQueries` until it lands: xterm.js answers terminal queries itself through `onData`,
// the same path as the person's keys, so an unmuted client would answer a program a second time (the daemon
// already answered) and take the size without a gesture. This swallows the queries the daemon answers, so xterm.js
// never replies to them. Replaced by the sdk module when the page is wired to the daemon.

import type { IDisposable, Terminal } from '@xterm/xterm'

const first = (params: (number | number[])[]): number => {
  const p = params[0]
  return typeof p === 'number' ? p : (p?.[0] ?? 0)
}

export function muteQueries(term: Terminal): IDisposable {
  const p = term.parser
  const handlers = [
    p.registerCsiHandler({ final: 'c' }, () => true), // DA1
    p.registerCsiHandler({ prefix: '>', final: 'c' }, () => true), // DA2
    p.registerCsiHandler({ final: 'n' }, (params) => [5, 6].includes(first(params))), // DSR status, cursor
    p.registerCsiHandler({ prefix: '?', final: 'n' }, (params) => first(params) === 6), // DECXCPR
    p.registerCsiHandler({ intermediates: '$', final: 'p' }, () => true), // DECRQM, ANSI modes
    p.registerCsiHandler({ prefix: '?', intermediates: '$', final: 'p' }, () => true), // DECRQM, private modes
    p.registerDcsHandler({ intermediates: '$', final: 'q' }, () => true), // DECRQSS
    ...[10, 11, 12].map((osc) => p.registerOscHandler(osc, (data) => data.split(';').includes('?'))), // colours
  ]
  return { dispose: () => handlers.forEach((h) => h.dispose()) }
}
