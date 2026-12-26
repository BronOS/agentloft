// The picture view's own words and kinds, and that the manifest offers it only what it can name a type for. From the
// plugin's folder: node --test test/
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { troubleWords, typeOf } from '../view/kinds.js'

const manifest = JSON.parse(readFileSync(new URL('../plugin.json', import.meta.url), 'utf8'))
const opener = (id) => manifest.contributes.openers.find((o) => o.id === id)

test('every ending the picture view is offered has a type', { timeout: 2000 }, () => {
  for (const ending of opener('picture').files) assert.match(typeOf(`A${ending.toUpperCase()}`), /^image\//, ending)
})

test('a name it does not know has none', { timeout: 2000 }, () => {
  for (const name of ['png', 'a.txt', 'a.', 'a.constructor']) assert.equal(typeOf(name), '', name)
})

test('a read that failed is told by its reason, without the file’s path', { timeout: 2000 }, () => {
  assert.equal(troubleWords({ reason: 'tooBig' }), 'Above 64 MB, too big to show here.')
  assert.equal(troubleWords({ reason: 'notFound' }), 'This file is gone.')
  assert.equal(troubleWords(new Error('/secret/path')), 'The picture could not be read.')
})

test('it asks for no right: the files it opens are all it has', { timeout: 2000 }, () => {
  assert.equal(manifest.capabilities, undefined)
  assert.deepEqual(opener('editor').files, ['*'])
  assert.equal(opener('editor').write, true)
  assert.equal(opener('picture').write, undefined)
})
