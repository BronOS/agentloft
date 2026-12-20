// An agent's status as the window draws and says it. The daemon computes the status; the window only names it.

import type { StatusName } from '../ui/kit.tsx'

/** The words for each status, wherever the window shows or announces one. */
export const STATUS_WORDS: Readonly<Record<StatusName, string>> = {
  starting: 'starting',
  busy: 'working',
  waiting: 'waiting',
  'needs-you': 'needs you',
  exited: 'exited',
  unknown: 'unknown',
}

const FROM_WIRE: Readonly<Record<string, StatusName>> = {
  starting: 'starting',
  busy: 'busy',
  waiting: 'waiting',
  needsYou: 'needs-you',
  exited: 'exited',
  unknown: 'unknown',
}

/** A status from the wire. The list is open: a name this window does not know reads as unknown. */
export function statusFromWire(name: string): StatusName {
  return Object.hasOwn(FROM_WIRE, name) ? FROM_WIRE[name]! : 'unknown'
}
