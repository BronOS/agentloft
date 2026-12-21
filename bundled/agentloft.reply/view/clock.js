// A reply's time as the person's page writes it, for the page and the backend alike: the backend has no locale or
// zone of its own worth using (Deno runs without LANG), so the page tells it its own (`here`), and both pass it.

const minute = (at) => Math.floor(new Date(at).getTime() / 60_000)

/** @typedef {{ locale?: string, timeZone?: string, hourCycle?: string }} Where */

const CYCLES = ['h11', 'h12', 'h23', 'h24']

/** The page's clock: its locale, zone and hour cycle, as the browser resolves them. @returns {Where} */
export function here() {
  const o = new Intl.DateTimeFormat([], { hour: 'numeric', minute: '2-digit' }).resolvedOptions()
  return { locale: o.locale, timeZone: o.timeZone, ...(o.hourCycle ? { hourCycle: o.hourCycle } : {}) }
}

/** `where`, with each word a clock can take; the rest left to the system's. @param {Where} where */
function options(where) {
  const o = {}
  try {
    if (typeof where.timeZone === 'string') o.timeZone = new Intl.DateTimeFormat('en', { timeZone: where.timeZone }).resolvedOptions().timeZone
  } catch { /* not a zone */ }
  if (typeof where.hourCycle === 'string' && CYCLES.includes(where.hourCycle)) o.hourCycle = where.hourCycle
  let locale = []
  try {
    if (typeof where.locale === 'string') locale = Intl.getCanonicalLocales(where.locale)
  } catch { /* not a locale */ }
  return { locale, o }
}

/**
 * `at` to the minute; to the second when another time of `others` falls in the same minute, so two replies of one
 * minute read apart. The same time again is the same reply, not another. In `where`'s locale, zone and hour cycle.
 * @param {string} at
 * @param {readonly (string | undefined | null)[]} [others]
 * @param {Where} [where]
 */
export function clock(at, others = [], where = {}) {
  const m = minute(at)
  const twin = others.some((o) => typeof o === 'string' && o !== at && minute(o) === m)
  const { locale, o } = options(where)
  return new Date(at).toLocaleTimeString(locale, { ...o, hour: 'numeric', minute: '2-digit', ...(twin ? { second: '2-digit' } : {}) })
}
