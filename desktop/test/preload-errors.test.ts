import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mainError } from '../src/preload/errors.ts'

test("a refusal from main reaches the page in main's own words, without Electron's", () => {
  const wrapped = new Error("Error invoking remote method 'agentloft:confirmWiden': Error: agentloft could not read the plugin")
  assert.equal(mainError(wrapped).message, 'agentloft could not read the plugin')
  assert.equal(mainError(new Error('plain')).message, 'plain')
  assert.equal(mainError('text').message, 'text')
})
