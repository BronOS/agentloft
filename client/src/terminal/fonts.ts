// Terminal fonts by name: any font this computer has. A page cannot list the fonts installed, and
// `document.fonts.check()` answers true for any name that is not a web font, so a font is found the way browsers
// fall back: text drawn in it measures differently from the generic families it would otherwise get.

/** Offered in the font field; any other name can be typed. */
export const FONT_SUGGESTIONS = [
  'SF Mono',
  'Menlo',
  'Monaco',
  'JetBrains Mono',
  'MesloLGS NF',
  'Fira Code',
  'Source Code Pro',
  'Cascadia Code',
  'Courier New',
]

const FALLBACK = 'ui-monospace, Menlo, Monaco, monospace'
const GENERIC = ['monospace', 'serif', 'sans-serif']
const SAMPLE = 'mmmmmmmmmmlli1 0O@#WMwi'

/** A font name as a CSS family list, with the fallbacks after it. */
export function fontFamily(name: string): string {
  const clean = name.trim()
  // No control characters: the list goes into a CSS font shorthand.
  if (!clean || clean.length > 100 || /\p{Cc}/u.test(clean)) return FALLBACK
  return `"${clean.replace(/["\\]/g, '\\$&')}", ${FALLBACK}`
}

let canvas: CanvasRenderingContext2D | null | undefined

/** Whether this browser draws `name` from a font it has, rather than a fallback. Undefined when it cannot tell. */
export function fontInstalled(name: string): boolean | undefined {
  canvas ??= typeof document === 'undefined' ? null : document.createElement('canvas').getContext('2d')
  const c = canvas
  if (!c || !name.trim()) return undefined
  const width = (font: string) => {
    c.font = `40px ${font}`
    return c.measureText(SAMPLE).width
  }
  const quoted = fontFamily(name).split(',')[0]!
  return GENERIC.some((g) => width(`${quoted}, ${g}`) !== width(g))
}
