// @vitest-environment node
// Checks on the component stylesheet's own rules, where layout matters and a DOM without layout cannot see it.

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const css = readFileSync(fileURLToPath(new URL('../theme/al.css', import.meta.url)), 'utf8')

/** The declarations of the first rule whose selector is exactly `selector`. */
function rule(selector: string): string {
  const at = css.indexOf(`${selector} {`)
  if (at < 0) throw new Error(`no rule for ${selector}`)
  return css.slice(at, css.indexOf('}', at))
}

describe('the component stylesheet', () => {
  it('a segmented control is the box its hidden radios sit in, so they never stretch a scrolling dialog', () => {
    expect(rule('.al-seg input')).toMatch(/position:\s*absolute/)
    expect(rule('.al-seg')).toMatch(/position:\s*relative/)
  })
})
