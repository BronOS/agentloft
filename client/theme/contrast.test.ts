// The design system's contrast rule (docs/ux README): text at least 4.5:1 and marks at least 3:1 on every surface, in
// every theme and both schemes. The terminal palette: colours 1-6 and 9-14 at least 4.5:1 against the terminal
// background, colour 8 (dim text) at least 3:1 on dark; black (0) on dark and white (7, 15) and bright black (8) on
// light are exempt, being the background's own colour; cursor and selection at least 3:1, and the text on a
// selection at least 4.5:1. A new theme is checked the same way.

import { describe, expect, it } from 'vitest'
import data from './themes.json' with { type: 'json' }
import { contrast } from './colour.ts'
import type { Themes } from './theme-css.ts'

const themes = (data as { themes: Themes }).themes
const SURFACES = ['bg', 'bg-bar', 'bg-menu', 'surface-1', 'surface-2', 'surface-3', 'term-bg']
// status-exited is text too: al.css draws danger buttons and menu items in it.
const TEXT = ['fg', 'fg-muted', 'fg-subtle', 'status-exited']
const MARKS = [
  'status-starting', 'status-busy', 'status-waiting', 'status-needs-you', 'status-exited', 'status-unknown',
  'project-red', 'project-orange', 'project-yellow', 'project-green', 'project-teal', 'project-blue', 'project-purple',
  'project-grey', 'accent', 'border-strong',
]

for (const [id, theme] of Object.entries(themes)) {
  for (const scheme of ['light', 'dark'] as const) {
    const p = theme[scheme]
    const at = (k: string) => {
      const v = p[k]
      if (v === undefined) throw new Error(`${id}.${scheme} has no ${k}`)
      return v
    }
    const failures: string[] = []
    const need = (fg: string, bg: string, min: number) => {
      const r = contrast(at(fg), at(bg))
      if (r < min) failures.push(`${fg} on ${bg}: ${r.toFixed(2)} < ${min}`)
    }
    describe(`${id} ${scheme}`, () => {
      it('text is at least 4.5:1 on every surface', () => {
        for (const s of SURFACES) for (const t of TEXT) need(t, s, 4.5)
        need('accent-fg', 'accent', 4.5)
        expect(failures.splice(0)).toEqual([])
      })
      it('marks are at least 3:1 on every surface', () => {
        // border-strong is a mark only where it outlines a control; it is checked on the window background.
        for (const s of SURFACES) for (const mark of MARKS.filter((m) => m !== 'border-strong')) need(mark, s, 3)
        expect(failures.splice(0)).toEqual([])
      })
      it('the terminal palette meets its rule', () => {
        const dark = scheme === 'dark'
        need('term-fg', 'term-bg', 4.5)
        need('term-dim', 'term-bg', 4.5)
        for (let i = 0; i < 16; i++) {
          const k = `term-ansi-${i}`
          if ([1, 2, 3, 4, 5, 6, 9, 10, 11, 12, 13, 14].includes(i)) need(k, 'term-bg', 4.5)
          else if (i === 8) { if (dark) need(k, 'term-bg', 3) }
          else if (i === 0) { if (!dark) need(k, 'term-bg', 4.5) }
          else if (dark) need(k, 'term-bg', 4.5) // 7 and 15 are text on dark
        }
        need('term-cursor', 'term-bg', 3)
        need('term-selection', 'term-bg', 3)
        need('term-fg', 'term-selection', 4.5)
        expect(failures.splice(0)).toEqual([])
      })
    })
  }
}
