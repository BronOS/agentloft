// The theme stylesheet, generated from `themes.json` at build time (and checked by `contrast.test.ts`). Each theme is
// one block of `--al-<key>: light-dark(<light>, <dark>)`, so following the system, or a forced light or dark, is only
// `color-scheme` on the root: no script runs when the scheme changes. The first theme is also the plain `:root`
// default, so a page whose `data-theme` is not set yet (or names a theme that no longer exists) still has every
// variable. Plugin views (a later step) get resolved values, never `light-dark()`: WebKit does not pass the scheme into
// iframes.

export type Palette = Record<string, string>
export type Theme = { name: string; light: Palette; dark: Palette }
export type Themes = Record<string, Theme>

/** A colour the daemon and the browser both read the same way: `#rgb`, `#rrggbb`, `#rrggbbaa` or `rgb(r g b / a)`. */
const COLOUR = /^(#[0-9a-f]{3}|#[0-9a-f]{6}|#[0-9a-f]{8}|rgb\(\d{1,3} \d{1,3} \d{1,3}( \/ (0|1|0?\.\d+))?\))$/
const ID = /^[a-z][a-z0-9-]*$/

/** Refuses a theme set that is not exactly the shape the app draws with: same keys in every palette, every value a
 * colour, every id and key a plain name. A bad value never reaches the stylesheet. */
export function check(themes: Themes): void {
  const ids = Object.keys(themes)
  if (ids.length === 0) throw new Error('no themes')
  const keys = Object.keys(themes[ids[0]!]!.light).toSorted().join(' ')
  for (const id of ids) {
    if (!ID.test(id)) throw new Error(`theme id "${id}" is not a plain name`)
    for (const scheme of ['light', 'dark'] as const) {
      const palette = themes[id]![scheme]
      if (Object.keys(palette).toSorted().join(' ') !== keys) throw new Error(`${id}.${scheme} does not have the same keys as the others`)
      for (const [key, value] of Object.entries(palette)) {
        if (!ID.test(key)) throw new Error(`${id}.${scheme}: key "${key}" is not a plain name`)
        if (!COLOUR.test(value)) throw new Error(`${id}.${scheme}.${key}: "${value}" is not a colour`)
      }
    }
  }
}

export function themeCss(themes: Themes): string {
  check(themes)
  const ids = Object.keys(themes)
  const block = (id: string) => {
    const t = themes[id]!
    return Object.keys(t.light)
      .map((k) => `  --al-${k}: light-dark(${t.light[k]}, ${t.dark[k]});`)
      .join('\n')
  }
  return [
    '/* Generated from client/theme/themes.json by theme-css.ts; do not edit. */',
    ':root { color-scheme: light dark; }',
    ":root[data-scheme='light'] { color-scheme: light; }",
    ":root[data-scheme='dark'] { color-scheme: dark; }",
    ...ids.map((id, i) => `${i === 0 ? ':root, ' : ''}:root[data-theme='${id}'] {\n${block(id)}\n}`),
    '',
  ].join('\n')
}
