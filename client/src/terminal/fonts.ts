// A terminal font by name, as xterm.js takes it: the name first, then the fallbacks drawn when this computer lacks
// it. Which fonts are installed comes from the daemon (`system.fonts`): a page cannot list them. The app ships one
// font of its own (`theme/fonts/`, named in `al.css`), first among the fallbacks, so every computer draws the same
// cells, Russian and box drawing included.

/** The monospace font the app ships. */
export const BUILT_IN = 'JetBrains Mono'

const FALLBACK = `"${BUILT_IN}", ui-monospace, Menlo, Monaco, monospace`

/** A font name as a CSS family list, with the fallbacks after it. */
export function fontFamily(name: string): string {
  const clean = name.trim()
  // Always quoted (a family such as "0xProto Nerd Font" is not a valid bare name), and no control characters: the
  // list goes into a CSS font shorthand.
  if (!clean || clean.length > 100 || /\p{Cc}/u.test(clean)) return FALLBACK
  if (clean === BUILT_IN) return FALLBACK
  return `"${clean.replace(/["\\]/g, '\\$&')}", ${FALLBACK}`
}

/** Resolves once the regular and bold faces of `family` at `size` px are loaded, or known not to exist: cells
 * measured before that would keep a fallback's width. Never rejects; a family the browser cannot use is ready at
 * once, so there is no timer to race. */
export async function fontReady(size: number, family: string): Promise<void> {
  const fonts = document.fonts as FontFaceSet | undefined
  if (!fonts) return
  await Promise.allSettled([fonts.load(`${size}px ${family}`), fonts.load(`bold ${size}px ${family}`)])
}
