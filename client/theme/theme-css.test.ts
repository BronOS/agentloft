import { describe, expect, it } from 'vitest'
import data from './themes.json' with { type: 'json' }
import { check, themeCss, type Themes } from './theme-css.ts'

const themes = (data as { themes: Themes }).themes
const one = (light: Record<string, string>, dark: Record<string, string>, id = 'x'): Themes => ({ [id]: { name: 'X', light, dark } })

describe('theme.css', () => {
  it('has every key of every theme as light-dark()', () => {
    const css = themeCss(themes)
    for (const [id, t] of Object.entries(themes)) {
      expect(css).toContain(`:root[data-theme='${id}']`)
      for (const k of Object.keys(t.light)) expect(css).toContain(`--al-${k}: light-dark(${t.light[k]}, ${t.dark[k]});`)
    }
  })

  it('makes the first theme the plain :root default', () => {
    expect(themeCss(themes)).toMatch(/^:root, :root\[data-theme='hearth'\] \{/m)
  })

  it('gives every theme the terminal palette xterm needs', () => {
    for (const t of Object.values(themes)) {
      for (let i = 0; i < 16; i++) expect(t.light[`term-ansi-${i}`]).toBeDefined()
      for (const k of ['term-cursor', 'term-cursor-accent', 'term-selection']) expect(t.dark[k]).toBeDefined()
    }
  })

  it('refuses a value that is not a colour, a missing key or an odd name', () => {
    expect(() => check(one({ bg: '#fff' }, { bg: 'red; } body { x: y' }))).toThrow(/not a colour/)
    expect(() => check(one({ bg: '#fff', fg: '#000' }, { bg: '#000' }))).toThrow(/same keys/)
    expect(() => check(one({ 'b g': '#fff' }, { 'b g': '#000' }))).toThrow(/plain name/)
    expect(() => check(one({ bg: '#fff' }, { bg: '#000' }, "x'] {"))).toThrow(/plain name/)
    expect(() => check(one({ bg: 'rgb(1 2 3 / 0.5)' }, { bg: '#00000080' }))).not.toThrow()
  })
})
