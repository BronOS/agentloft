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

test('a command’s own key is a chord with Ctrl, Alt or ⌘, or none', () => {
  const s = key('', 'KeyR').shortcut
  const good = { moveLeft: s, newTab: null, laterCommand: s }
  assert.deepEqual(merge(null, { commandKeys: good }, true).commandKeys, good)
  for (const bad of [[], 'x', null, { newTab: 'Ctrl+T' }, { newTab: { ...s, ctrl: false } }]) assert.deepEqual(merge(null, { commandKeys: bad }, true).commandKeys, {})
})

test('what an earlier version kept still loads, and panels make room as they do by default', () => {
  const { panelsMakeRoom, centreWidth, centreHeight, ...before } = { ...clientDefaults(true), termSize: 16 }
  assert.deepEqual([panelsMakeRoom, centreWidth, centreHeight], [true, 720, 300])
  assert.deepEqual(merge(null, before, true), { ...clientDefaults(true), termSize: 16 })
})

test('the centre is at least 400 to 2000 by 160 to 1200 pixels', () => {
  const size = (centreWidth: unknown, centreHeight: unknown) => {
    const s = merge(null, { centreWidth, centreHeight }, false)
    return [s.centreWidth, s.centreHeight]
  }
  assert.deepEqual(size(400, 160), [400, 160])
  assert.deepEqual(size(2000, 1200), [2000, 1200])
  for (const [w, h] of [[399, 159], [2001, 1201], [500.5, 200.5], ['800', '400'], [Number.NaN, null]]) assert.deepEqual(size(w, h), [720, 300])
})
