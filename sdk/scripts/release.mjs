// Builds an SDK release: `node scripts/release.mjs <version>` writes `releases/<version>/` (view.js,
// frame-links.js, al.css, plugin.d.ts, view.d.ts, api.json, manifest.schema.json, since.json, index.json with a sha256
// a file) and lists a release in
// `releases/versions.json`. A release folder never changes once written; only a `-dev` one (the release being
// made) is built again, and it is deleted when its major's first release is cut. The daemon embeds the folders and
// serves `/sdk/<version>/…` and `/sdk/<major>/…` (the newest release of that major).

import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { build as esbuild } from 'esbuild'

export const SDK = join(import.meta.dirname, '..')
export const RELEASES = join(SDK, 'releases')
const AL_CSS = join(SDK, '../client/theme/al.css')
const VERSION = /^(\d+)\.(\d+)\.(\d+)(-dev)?$/

export function parseVersion(v) {
  const m = VERSION.exec(v)
  if (!m) throw new Error(`"${v}" is not a release version (M.m.p, or M.m.p-dev)`)
  return { major: +m[1], minor: +m[2], patch: +m[3], dev: m[4] !== undefined }
}

export const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')

async function bundle(entry, format, banner) {
  const out = await esbuild({
    entryPoints: [join(SDK, entry)],
    bundle: true,
    format,
    target: 'safari17',
    write: false,
    charset: 'utf8',
    legalComments: 'none',
    banner: { js: banner },
  })
  return out.outputFiles[0].text
}

/** al.css names its fonts relative to itself; a release serves them from the daemon's `/theme/fonts/`. */
export function releaseCss(css) {
  const out = css.replaceAll("url('fonts/", "url('/theme/fonts/")
  const relative = /url\(\s*(?!['"]?(?:\/theme\/fonts\/|data:))/.exec(out)
  if (relative) throw new Error(`al.css has a url() the release cannot serve: ${out.slice(relative.index, relative.index + 60)}`)
  return out
}

/** One .d.ts from tsc's files, in order: their declarations, without the imports and re-exports between them. */
function joinDts(dir, files, header) {
  const parts = files.map((f) =>
    readFileSync(join(dir, f), 'utf8')
      .replace(/^(?:import|export)\s[^;]*?\sfrom\s+'[^']+';\n/gms, '')
      .replace(/^export \{\};\n/gm, '')
      .replace(/^export (?:type )?\{[^}]*\};\n/gm, '')
      .trim(),
  )
  return `${header}\n\n${parts.filter((p) => p !== '').join('\n\n')}\n`
}

function declarations(version) {
  const tmp = mkdtempSync(join(tmpdir(), 'al-dts-'))
  try {
    const config = {
      compilerOptions: {
        target: 'es2024',
        module: 'nodenext',
        moduleResolution: 'nodenext',
        strict: true,
        declaration: true,
        emitDeclarationOnly: true,
        allowImportingTsExtensions: true,
        removeComments: false,
        outDir: join(tmp, 'out'),
        rootDir: SDK,
        lib: ['es2024', 'esnext.disposable', 'dom'],
        types: [],
      },
      files: [join(SDK, 'src/plugin/index.ts'), join(SDK, 'view/src/index.ts')],
    }
    writeFileSync(join(tmp, 'tsconfig.json'), JSON.stringify(config))
    execFileSync(join(SDK, 'node_modules/.bin/tsc'), ['-p', join(tmp, 'tsconfig.json')], { stdio: 'inherit' })
    const out = join(tmp, 'out')
    const plugin = joinDts(
      join(out, 'src/plugin'),
      ['base.d.ts', 'from.d.ts', 'errors.d.ts', 'handles.d.ts', 'services.d.ts', 'well-known.d.ts', 'ctx.d.ts', 'index.d.ts'],
      `// agentloft plugin API ${version}: the types of "agentloft:plugin". Point the specifier at this file (tsconfig
// "paths", or deno.json "imports") to type-check a plugin's backend; the host provides the module itself.`,
    )
    const view = joinDts(
      out,
      ['src/plugin/base.d.ts', 'src/plugin/errors.d.ts', 'view/src/types.d.ts', 'view/src/index.d.ts'],
      `// agentloft page module ${version}: the types of "/sdk/${parseVersion(version).major}/view.js". Point that import at
// this file (tsconfig "paths") to type-check a plugin's pages; the daemon serves the module itself.`,
    )
    return { plugin, view }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

/** Every file of a release, as bytes, by name. Building twice from the same source gives the same bytes. */
export async function build(version) {
  parseVersion(version)
  const files = new Map()
  const text = (name, s) => files.set(name, Buffer.from(s, 'utf8'))
  text('view.js', await bundle('view/src/index.ts', 'esm', `/* agentloft SDK ${version}: the page module. */`))
  text('frame-links.js', await bundle('view/src/frame-links.ts', 'iife', `/* agentloft SDK ${version}: links in a nested frame. */`))
  text('al.css', releaseCss(readFileSync(AL_CSS, 'utf8')))
  const { plugin, view } = declarations(version)
  text('plugin.d.ts', plugin)
  text('view.d.ts', view)
  // What the freeze holds the major's later releases to (scripts/freeze.mjs).
  for (const f of ['api.json', 'manifest.schema.json', 'since.json']) files.set(f, readFileSync(join(SDK, 'plugin-api', f)))
  const index = { version, files: Object.fromEntries([...files].sort(([a], [b]) => (a < b ? -1 : 1)).map(([n, b]) => [n, sha256(b)])) }
  text('index.json', `${JSON.stringify(index, null, 2)}\n`)
  return files
}

export function releasedVersions() {
  return JSON.parse(readFileSync(join(RELEASES, 'versions.json'), 'utf8')).versions
}

export function releaseFolders() {
  return readdirSync(RELEASES, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
}

const byVersion = (a, b) => {
  const x = parseVersion(a)
  const y = parseVersion(b)
  return x.major - y.major || x.minor - y.minor || x.patch - y.patch || (x.dev === y.dev ? 0 : x.dev ? -1 : 1)
}
export const sortVersions = (list) => [...list].sort(byVersion)

/** A cut freezes what it copies: api.json must be what the types say, and an addition to the major's last release. */
async function frozenEnough(major) {
  const { API_JSON, current } = await import('./api.mjs')
  const { frozenBreaks } = await import('./freeze.mjs')
  if (current() !== readFileSync(API_JSON, 'utf8')) throw new Error('plugin-api/api.json is not current: run node scripts/api.mjs and review the diff')
  const json = (f) => JSON.parse(readFileSync(join(SDK, 'plugin-api', f), 'utf8'))
  const now = { api: json('api.json'), schema: json('manifest.schema.json'), since: json('since.json') }
  const { base, breaks } = frozenBreaks(RELEASES, now, major)
  if (breaks.length > 0) throw new Error(`not an addition to ${base}:\n  ${breaks.join('\n  ')}\nchange it back, or cut the next major`)
}

async function main(version) {
  const v = parseVersion(version)
  const dir = join(RELEASES, version)
  if (existsSync(dir) && !v.dev) throw new Error(`releases/${version} exists, and a release never changes: cut the next version`)
  if (!v.dev) await frozenEnough(v.major)
  const files = await build(version)
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  for (const [name, bytes] of files) writeFileSync(join(dir, name), bytes)
  if (!v.dev) {
    for (const f of releaseFolders()) {
      const o = parseVersion(f)
      if (o.dev && o.major === v.major) rmSync(join(RELEASES, f), { recursive: true })
    }
    const versions = sortVersions([...releasedVersions(), version])
    writeFileSync(join(RELEASES, 'versions.json'), `${JSON.stringify({ versions }, null, 2)}\n`)
  }
  console.log(`releases/${version}: ${[...files.keys()].join(', ')}`)
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const version = process.argv[2]
  if (!version) {
    console.error('usage: node scripts/release.mjs <version>   (e.g. 1.0.0-dev, 1.0.0)')
    process.exit(2)
  }
  main(version).catch((e) => {
    console.error(e instanceof Error ? e.message : e)
    process.exit(1)
  })
}
