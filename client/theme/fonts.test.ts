// The terminal waits for its font before it measures cells. The wait goes through `document.fonts` and must end on its
// own whatever the name: a font that does not exist, a family the browser cannot parse, or no font API at all.

import { afterEach, describe, expect, it } from 'vitest'
import { BUILT_IN, fontFamily, fontReady } from '../src/terminal/fonts.ts'

const real = Object.getOwnPropertyDescriptor(document, 'fonts')
/** Puts a stand-in for `document.fonts` with this `load`, and records what was asked. */
function fonts(load: (font: string) => Promise<unknown>) {
  const asked: string[] = []
  Object.defineProperty(document, 'fonts', { configurable: true, value: { load: (f: string) => (asked.push(f), load(f)) } })
  return asked
}
afterEach(() => {
  if (real) Object.defineProperty(document, 'fonts', real)
  else delete (document as { fonts?: unknown }).fonts
})

describe('fontReady', () => {
  it('a missing font is ready too', async () => {
    const asked = fonts(async () => [])
    await expect(fontReady(13, fontFamily('No Such Font'))).resolves.toBeUndefined()
    // Regular and bold: xterm draws both, and each has its own file.
    expect(asked).toEqual([`13px ${fontFamily('No Such Font')}`, `bold 13px ${fontFamily('No Such Font')}`])
  })

  it('a family the browser refuses is ready too', async () => {
    fonts(() => Promise.reject(new DOMException('bad font', 'SyntaxError')))
    await expect(fontReady(13, '"')).resolves.toBeUndefined()
  })

  it('a page without the font API is ready at once', async () => {
    Object.defineProperty(document, 'fonts', { configurable: true, value: undefined })
    await expect(fontReady(13, fontFamily(BUILT_IN))).resolves.toBeUndefined()
  })
})

describe('fontFamily', () => {
  it('puts the built-in font first among the fallbacks, once', () => {
    expect(fontFamily('Menlo')).toMatch(/^"Menlo", "JetBrains Mono", /)
    expect(fontFamily(BUILT_IN)).toMatch(/^"JetBrains Mono", (?!.*JetBrains)/)
    expect(fontFamily('')).toMatch(/^"JetBrains Mono", /)
  })
})
