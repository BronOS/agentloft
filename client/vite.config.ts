// The client's build: a static `dist/` that the daemon embeds at compile time. Hashed bundles go to `assets/`
// (served immutable); `boot.js` and the two theme stylesheets keep stable paths, since the page links them before any
// script runs, and plugin views (a later step) load the same `theme/al.css`. No inline script anywhere: the daemon's
// CSP is `script-src 'self'`.

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { defineConfig, type Plugin } from 'vitest/config'
import { themeCss, type Themes } from './theme/theme-css.ts'

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url))

/** Emits `theme/al.css` (verbatim) and `theme/theme.css` (generated) at stable paths. */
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
