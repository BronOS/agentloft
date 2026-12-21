// A reply's time as the system writes it, for the page and the backend alike.

const minute = (at) => Math.floor(new Date(at).getTime() / 60_000)

/**
 * `at` to the minute; to the second when another time of `others` falls in the same minute, so two replies of one
 * minute read apart. The same time again is the same reply, not another.
 * @param {string} at
 * @param {readonly (string | undefined | null)[]} [others]
 */
export function clock(at, others = []) {
  const m = minute(at)
  const twin = others.some((o) => typeof o === 'string' && o !== at && minute(o) === m)
  return new Date(at).toLocaleTimeString([], twin ? { hour: 'numeric', minute: '2-digit', second: '2-digit' } : { hour: 'numeric', minute: '2-digit' })
}
