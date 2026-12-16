// A terminal font by name, as xterm.js takes it: the name first, then the fallbacks drawn when this computer lacks
// it. Which fonts are installed comes from the daemon (`system.fonts`): a page cannot list them.

const FALLBACK = 'ui-monospace, Menlo, Monaco, monospace'

/** A font name as a CSS family list, with the fallbacks after it. */
export function fontFamily(name: string): string {
  const clean = name.trim()
  // Always quoted (a family such as "0xProto Nerd Font" is not a valid bare name), and no control characters: the
  // list goes into a CSS font shorthand.
  if (!clean || clean.length > 100 || /\p{Cc}/u.test(clean)) return FALLBACK
  return `"${clean.replace(/["\\]/g, '\\$&')}", ${FALLBACK}`
}
