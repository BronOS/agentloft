import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { test } from 'node:test'
import { pathOf } from '../src/preload/paths.ts'

test('only the window on this computer’s daemon says where a file is', () => {
  const read = (name: string) => readFileSync(new URL(`../src/preload/${name}`, import.meta.url), 'utf8')
  const all = readdirSync(new URL('../src/preload/', import.meta.url)).filter((name) => /getPathForFile/.test(read(name)))
  assert.deepEqual(all, ['preload.ts'], 'not another computer’s window, which could be told to read this disk')
  assert.match(read('preload.ts'), /pathOf: \(file: unknown\) => \(sameOriginFrame\(window\) \? '' :/, 'nor a frame in it')
})

test('a file on the disk has its path, anything else has none', () => {
  const file = new File(['x'], 'a.png')
  assert.equal(pathOf(file, (f) => `/Users/dana/${f.name}`), '/Users/dana/a.png')
  assert.equal(pathOf(file, () => ''), '')
  assert.equal(pathOf(file, () => 'a.png'), '', 'never a name alone')
  const throws = () => {
    throw new TypeError('not a File')
  }
  assert.equal(pathOf('/etc/passwd', throws), '')
  assert.equal(pathOf(file, () => undefined as unknown as string), '')
})
