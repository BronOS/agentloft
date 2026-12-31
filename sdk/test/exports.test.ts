// The sdk's public modules are a list in its package.json: a module off the list does not resolve by the package's
// name, so the web client (and a plugin) can reach the daemon only through what is listed. The layout test uses that
// way only, so what it proves holds for any client.

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'

const sdk = join(import.meta.dirname, '..')
const exportsOf = (JSON.parse(readFileSync(join(sdk, 'package.json'), 'utf8')) as { exports: Record<string, string> })
  .exports

/** The public modules, as the package's name spells them. */
const PUBLIC = [
  'client.ts',
  'client-settings.ts',
  'protocol.gen.ts',
  'plugin.gen.ts',
  'view.ts',
  'layout.ts',
  'commands.ts',
  'keymap.ts',
  'bridge.ts',
  'mute-queries.ts',
  'drawing.ts',
  'xterm/*',
  'plugin/*',
]

const isPublic = (file: string) =>
  PUBLIC.some((p) =>
    p.endsWith('/*') ? file.startsWith(p.slice(0, -1)) && !file.slice(p.length - 1).includes('/') : file === p,
  )

/** Every module under src/, as a path relative to it. */
function sources(dir = join(sdk, 'src')): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory()
      ? sources(join(dir, e.name))
      : e.name.endsWith('.ts')
        ? [relative(join(sdk, 'src'), join(dir, e.name))]
        : [],
  )
}

/** Resolves `@agentloft/sdk/<file>` as an importer inside the package does (a package may import itself by name). */
function resolves(file: string): string | Error {
  try {
    return import.meta.resolve(`@agentloft/sdk/${file}`)
  } catch (e) {
    return e as Error
  }
}

describe('the sdk names its public modules', () => {
  it('lists exactly the public modules', () => {
    assert.deepEqual(Object.keys(exportsOf).sort(), PUBLIC.map((p) => `./${p}`).sort())
    for (const [key, target] of Object.entries(exportsOf)) assert.equal(target, key.replace('./', './src/'), key)
  })

  it('a module off the list does not resolve', () => {
    const all = sources()
    const off = all.filter((f) => !isPublic(f))
    // Positive control: there is something off the list (the frame decoder, today), and every listed module that
    // exists resolves to its own file.
    assert.ok(off.length > 0, 'every module is public: nothing to check')
    for (const f of all.filter(isPublic)) {
      const at = resolves(f)
      assert.ok(typeof at === 'string', `${f} is public but does not resolve: ${String(at)}`)
      assert.equal(at, new URL(`../src/${f}`, import.meta.url).href, f)
    }
    for (const f of off) {
      const at = resolves(f)
      assert.ok(at instanceof Error, `${f} is not public but resolves to ${String(at)}`)
      assert.equal((at as NodeJS.ErrnoException).code, 'ERR_PACKAGE_PATH_NOT_EXPORTED', f)
    }
  })

  it('the layout test uses the public modules', () => {
    for (const file of ['layout.test.ts', 'layout-cases.ts']) {
      const text = readFileSync(join(import.meta.dirname, file), 'utf8')
      const specifiers = [...text.matchAll(/(?:\bfrom\s+|\bimport\s*\(\s*|^\s*import\s+)['"]([^'"]+)['"]/gm)].map(
        (m) => m[1]!,
      )
      const sdkOnes = specifiers.filter((s) => s.startsWith('@agentloft/sdk/'))
      assert.ok(sdkOnes.length > 0, `${file} imports nothing of the sdk: the check would pass for nothing`)
      for (const s of sdkOnes) assert.ok(isPublic(s.slice('@agentloft/sdk/'.length)), `${file}: ${s} is not public`)
      // No path into the sdk's sources; other test files of this folder (the daemon's setup, the cases) are fine.
      for (const s of specifiers.filter((x) => x.startsWith('.'))) {
        assert.ok(!/(^|\/)src(\/|$)/.test(s) && !s.startsWith('../'), `${file}: ${s} reaches into the sdk by path`)
      }
    }
  })
})
