// Rules about the app's own source, checked by reading it.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'

const root = join(import.meta.dirname, '..')

async function sources(): Promise<{ path: string; text: string }[]> {
  const out: { path: string; text: string }[] = []
  for (const dir of ['src', 'first-run']) {
    for (const f of await readdir(join(root, dir), { recursive: true })) {
      if (!/\.(ts|js|mjs|html)$/.test(f)) continue
      out.push({ path: `${dir}/${f}`, text: await readFile(join(root, dir, f), 'utf8') })
    }
  }
  out.push({ path: 'build.mjs', text: await readFile(join(root, 'build.mjs'), 'utf8') })
  return out
}

test('one new BrowserWindow in the source, in the window factory', async () => {
  const hits = (await sources()).flatMap((s) => (s.text.match(/new\s+(electron\.)?BrowserWindow\s*\(/g) ?? []).map(() => s.path))
  assert.deepEqual(hits, ['src/main/windows.ts'])
})

test('main holds no credential: the source never names the token file', async () => {
  for (const s of await sources()) assert.doesNotMatch(s.text, /local-token|local_token|localToken/, s.path)
})

test('the sdk comes only through its package', async () => {
  for (const s of await sources()) {
    for (const m of s.text.matchAll(/from\s+['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]/g)) {
      const spec = m[1] ?? m[2]!
      assert.doesNotMatch(spec, /(^|\/)sdk\/src\b|\.\.\/\.\.\/sdk|^\.\.\/sdk/, `${s.path} imports ${spec}`)
    }
  }
})

test('no page gets Node, and no window turns the sandbox off', async () => {
  for (const s of await sources()) {
    assert.doesNotMatch(s.text, /nodeIntegration:\s*true|sandbox:\s*false|contextIsolation:\s*false|webSecurity:\s*false/, s.path)
  }
})

test('each kind of session has one rule for downloads, and none is given a path or opened', async () => {
  const all = await sources()
  const count = (re: RegExp) => all.flatMap((s) => (s.text.match(re) ?? []).map(() => s.path)).sort()
  assert.deepEqual(count(/\.on\('will-download'/g), ['src/main/downloads.ts', 'src/main/pages.ts'])
  assert.deepEqual(count(/(?<!function )\bguardDownloads\(/g), ['src/main/main.ts', 'src/main/remotes.ts'])
  assert.deepEqual(count(/\bsetSavePath\b|\bgetSavePath\b|\bdownloadURL\b/g), [])
})

test('a daemon’s storage is cleared in one place, after its pages were asked about their drafts too', async () => {
  const hits = (await sources()).filter((s) => s.text.includes('clearStorageData'))
  assert.deepEqual(hits.map((s) => s.path), ['src/main/remotes.ts'])
  assert.match(hits[0]!.text, /if \(!\(await mayGoForGood\(windows, \(ids, gave\) => d\.mayGo\(ids, true, gave\)\)\)\) return\n[\s\S]*clearStorageData/)
})
