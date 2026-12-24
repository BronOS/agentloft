// Builds the app into dist/: main and the three preloads bundled to CommonJS (Electron loads a sandboxed preload only
// as one script), and the first-run page with the design system's stylesheet, theme and fonts beside it.

import { build } from 'esbuild'
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { themeCss } from '../client/theme/theme-css.ts'

const here = dirname(fileURLToPath(import.meta.url))
const out = join(here, 'dist')
const theme = join(here, '../client/theme')

await rm(out, { recursive: true, force: true })
const common = { bundle: true, platform: 'node', format: 'cjs', target: 'node22', external: ['electron'], logLevel: 'warning', legalComments: 'none' }
await Promise.all([
  build({ ...common, entryPoints: [join(here, 'src/main/main.ts')], outfile: join(out, 'main.cjs') }),
  build({ ...common, entryPoints: [join(here, 'src/preload/preload.ts')], outfile: join(out, 'preload.cjs'), define: { REMOTE: 'false' } }),
  build({ ...common, entryPoints: [join(here, 'src/preload/remote.ts')], outfile: join(out, 'remote-preload.cjs'), define: { REMOTE: 'true' } }),
  build({ ...common, entryPoints: [join(here, 'src/preload/first-run.ts')], outfile: join(out, 'first-run-preload.cjs') }),
])

const page = join(out, 'first-run')
await mkdir(join(page, 'theme'), { recursive: true })
await cp(join(here, 'first-run'), page, { recursive: true })
await cp(join(theme, 'al.css'), join(page, 'theme/al.css'))
await cp(join(theme, 'fonts'), join(page, 'theme/fonts'), { recursive: true, filter: (f) => !f.endsWith('.md') }) // the licences go too
await writeFile(join(page, 'theme/theme.css'), themeCss(JSON.parse(await readFile(join(theme, 'themes.json'), 'utf8')).themes))
