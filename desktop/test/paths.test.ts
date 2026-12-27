import assert from 'node:assert/strict'
import { test } from 'node:test'
import { pathOf } from '../src/preload/paths.ts'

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
