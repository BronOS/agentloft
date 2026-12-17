// The client's build: a static `dist/` that the daemon embeds at compile time. Hashed bundles go to `assets/`
// (served immutable); `boot.js`, the two theme stylesheets and the fonts keep stable paths, since the page links them
// before any script runs, plugin views (a later step) load the same `theme/al.css`, and it names its fonts by path. No inline script anywhere: the daemon's
// CSP is `script-src 'self'`.

import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { defineConfig, type Plugin } from 'vitest/config'
import { themeCss, type Themes } from './theme/theme-css.ts'

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url))

/** Emits `theme/al.css` (verbatim), `theme/theme.css` (generated) and `theme/fonts/` (verbatim, licences included)
 * at stable paths. */
function themeFiles(): Plugin {
  return {
    name: 'agentloft-theme',
    buildStart() {
      this.addWatchFile(here('theme/themes.json'))
      this.addWatchFile(here('theme/al.css'))
    },
    generateBundle() {
      const themes = (JSON.parse(readFileSync(here('theme/themes.json'), 'utf8')) as { themes: Themes }).themes
      this.emitFile({ type: 'asset', fileName: 'theme/al.css', source: readFileSync(here('theme/al.css'), 'utf8') })
      this.emitFile({ type: 'asset', fileName: 'theme/theme.css', source: themeCss(themes) })
      for (const f of readdirSync(here('theme/fonts'))) {
        if (/\.(woff2|txt)$/.test(f)) this.emitFile({ type: 'asset', fileName: `theme/fonts/${f}`, source: readFileSync(here(`theme/fonts/${f}`)) })
      }
    },
  }
}

export default defineConfig({
  plugins: [themeFiles()],
  build: {
    target: 'safari17',
    outDir: 'dist',
    emptyOutDir: true,
    // Never inline a module preload polyfill or small assets as data: the CSP allows scripts from files only.
    modulePreload: { polyfill: false },
    assetsInlineLimit: 0,
  },
  test: {
    environment: 'happy-dom',
    include: ['src/**/*.test.{ts,tsx}', 'theme/**/*.test.ts', 'test/**/*.test.ts'],
    testTimeout: 10_000,
  },
})
