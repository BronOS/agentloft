import assert from 'node:assert/strict'
import { test } from 'node:test'
import { clientDefaults, merge } from '../src/client-settings.ts'

const key = (action: string, code: string) => ({ plugin: 'dev.x.review', action, shortcut: { code, ctrl: true, alt: false, shift: false, meta: false } })

test('a good field is taken, a bad one leaves what was there, and an unknown one is dropped', () => {
  const now = { ...clientDefaults(false), termSize: 15, scheme: 'dark' as const }
  const next = merge(now, { termSize: 99, scheme: 'light', overlaySize: 85, theme: '../x', termFont: ' ', preset: 'emacs', cursorBlink: 'yes', extra: 1 }, false)
  assert.deepEqual(next, { ...now, scheme: 'light' })
  for (const none of [null, 'x', [], 3]) assert.deepEqual(merge(null, none, true), clientDefaults(true))
})

test('a plugin key is one chord for one action', () => {
  const plain = { ...key('a', 'Enter'), shortcut: { code: 'Enter', ctrl: false, alt: false, shift: true, meta: false } }
  const good = [key('review', 'KeyR'), key('open', 'KeyO')]
  assert.deepEqual(merge(null, { pluginKeys: good }, false).pluginKeys, good)
  for (const bad of [[key('a', 'KeyR'), key('b', 'KeyR')], [key('a', 'KeyR'), key('a', 'KeyO')], [{ plugin: 'x' }], 'x', [plain]]) {
    assert.deepEqual(merge(null, { pluginKeys: bad }, false).pluginKeys, [])
  }
})
