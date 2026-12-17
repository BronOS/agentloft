// The many-terminals test page's build: this folder's index.html and main.tsx, plus `boot.js` and `theme/` at the stable
// paths the real build has them, into a folder a debug daemon serves with `--client-dir`. Nothing here ships.
//
//   pnpm -C client exec vite build -c e2e/harness/vite.config.ts      (out: $HARNESS_OUT, else <tmp>/agentloft-harness)

import { readdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig, type Plugin } from 'vite'
import { themeCss, type Themes } from '../../theme/theme-css.ts'

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url))
const theme = (p: string) => here(`../../theme/${p}`)
export const HARNESS_OUT = process.env.HARNESS_OUT ?? join(tmpdir(), 'agentloft-harness')

/** The same theme files as the client's own build (client/vite.config.ts), at the same paths. */
function themeFiles(): Plugin {
  return {
    name: 'harness-theme',
    generateBundle() {
      const themes = (JSON.parse(readFileSync(theme('themes.json'), 'utf8')) as { themes: Themes }).themes
      this.emitFile({ type: 'asset', fileName: 'theme/al.css', source: readFileSync(theme('al.css'), 'utf8') })
      this.emitFile({ type: 'asset', fileName: 'theme/theme.css', source: themeCss(themes) })
      for (const f of readdirSync(theme('fonts'))) {
        if (/\.(woff2|txt)$/.test(f)) this.emitFile({ type: 'asset', fileName: `theme/fonts/${f}`, source: readFileSync(theme(`fonts/${f}`)) })
      }
    },
  }
}

export default defineConfig({
  root: here('.'),
  publicDir: here('../../public'),
  plugins: [themeFiles()],
  build: {
    target: 'esnext',
    outDir: HARNESS_OUT,
    emptyOutDir: true,
    modulePreload: { polyfill: false },
    assetsInlineLimit: 0,
  },
})
