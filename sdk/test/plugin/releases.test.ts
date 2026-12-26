// SDK releases: a released file never changes, a released version never disappears, and the newest release is what
// scripts/release.mjs builds from the source as it is.

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { RELEASES, SDK, build, parseVersion, releaseCss, releaseFolders, releasedVersions, sha256, sortVersions } from '../../scripts/release.mjs'

/** Every file under `dir`, by its path there. */
const filesIn = (dir: string) =>
  readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((e) => e.isFile())
    .map((e) => join(relative(dir, e.parentPath), e.name))
    .sort()

describe('SDK releases', () => {
  it('a_release_never_changes', () => {
    for (const v of releaseFolders()) {
      const dir = join(RELEASES, v)
      const index = JSON.parse(readFileSync(join(dir, 'index.json'), 'utf8')) as { version: string; files: Record<string, string> }
      assert.equal(index.version, v)
      assert.deepEqual(
        filesIn(dir).filter((f) => f !== 'index.json'),
        Object.keys(index.files).sort(),
        `releases/${v} holds exactly the files its index names`,
      )
      for (const [name, hash] of Object.entries(index.files)) {
        assert.equal(sha256(readFileSync(join(dir, name))), hash, `releases/${v}/${name} changed after its release`)
      }
    }
  })

  it('a released version never disappears, and every release is listed', () => {
    const listed = releasedVersions()
    const folders = releaseFolders()
    for (const v of listed) assert.ok(folders.includes(v), `releases/${v} disappeared`)
    for (const v of folders.filter((f) => !parseVersion(f).dev)) assert.ok(listed.includes(v), `releases/${v} is not in versions.json`)
    assert.deepEqual(listed, sortVersions(listed), 'versions.json is in order')
  })

  it('a -dev folder never sits beside a release of its major', () => {
    const folders = releaseFolders()
    for (const dev of folders.filter((f) => parseVersion(f).dev)) {
      const major = parseVersion(dev).major
      const released = folders.filter((f) => !parseVersion(f).dev && parseVersion(f).major === major)
      assert.deepEqual(released, [], `releases/${dev} should have been deleted when ${released[0]} was cut`)
    }
  })

  it('the_current_release_is_built_from_source', async () => {
    const newest = sortVersions(releaseFolders()).at(-1)
    assert.ok(newest !== undefined, 'no release folder')
    const files = await build(newest)
    assert.deepEqual([...files.keys()].sort(), filesIn(join(RELEASES, newest)), `releases/${newest} has other files than the source builds`)
    for (const [name, bytes] of files) {
      assert.equal(
        bytes.toString('utf8'),
        readFileSync(join(RELEASES, newest, name), 'utf8'),
        `releases/${newest}/${name} is not what the source builds: run node scripts/release.mjs ${newest} (a -dev release), or cut the next version`,
      )
    }
  })

  it('al.css in a release loads its fonts from /theme/fonts/', () => {
    assert.equal(releaseCss("src: url('fonts/Inter.woff2')"), "src: url('/theme/fonts/Inter.woff2')")
    assert.throws(() => releaseCss("background: url('img/x.png')"), /cannot serve/)
  })
})

describe('a release types an author\'s plugin', () => {
  it('its .d.ts files alone type-check a backend, a page and an editor with an extension', () => {
    const newest = sortVersions(releaseFolders()).at(-1)!
    const dir = join(RELEASES, newest)
    const tmp = mkdtempSync(join(tmpdir(), 'al-author-'))
    try {
      const config = {
        compilerOptions: {
          target: 'es2024',
          module: 'esnext',
          moduleResolution: 'bundler',
          strict: true,
          noEmit: true,
          lib: ['es2024', 'esnext.disposable', 'dom'],
          types: [],
          paths: { 'agentloft:plugin': [join(dir, 'plugin.d.ts')], [`/sdk/${parseVersion(newest).major}/view.js`]: [join(dir, 'view.d.ts')], [`/sdk/${parseVersion(newest).major}/editor.js`]: [join(dir, 'editor.d.ts')] },
        },
        files: [join(SDK, 'test/plugin/author/backend.ts'), join(SDK, 'test/plugin/author/page.ts'), join(SDK, 'test/plugin/author/editor.ts')],
      }
      writeFileSync(join(tmp, 'tsconfig.json'), JSON.stringify(config))
      execFileSync(join(SDK, 'node_modules/.bin/tsc'), ['-p', join(tmp, 'tsconfig.json')], { stdio: 'pipe' })
    } catch (e) {
      assert.fail(String((e as { stdout?: Buffer }).stdout ?? e))
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })
})
