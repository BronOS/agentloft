import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { keeper } from '../src/main/client-settings.ts'

test('none until a page starts them, then kept over a launch; a bad field changes nothing', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'al-own-'))
  try {
    const first = await keeper(dir, false)
    assert.equal(first.now(), null)
    await Promise.all([first.set({ termSize: 15 }), first.set({ theme: 'sage', overlaySize: 1 })])
    const again = await keeper(dir, false)
    assert.deepEqual([again.now()?.termSize, again.now()?.theme, again.now()?.overlaySize, again.now()?.preset], [15, 'sage', 90, 'ctrl'])
    const file = join(dir, 'client-settings.json')
    assert.equal((await stat(file)).mode & 0o777, 0o600)
    assert.match(await readFile(file, 'utf8'), /"termSize":15/)
    await writeFile(file, '{')
    assert.equal((await keeper(dir, false)).now(), null, 'a file that does not read')
  } finally {
    await rm(dir, { recursive: true })
  }
})
