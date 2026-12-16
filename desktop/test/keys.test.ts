import { test } from 'node:test'
import assert from 'node:assert/strict'
import { shortcut } from '../../sdk/src/xterm/keys.ts'

const k = (key: string, code: string, metaKey = true) => ({ key, code, metaKey })

test('Cmd shortcuts map to app actions; nothing with Cmd reaches xterm.js', () => {
  assert.equal(shortcut(k('k', 'KeyK')), 'clear')
  assert.equal(shortcut(k('c', 'KeyC')), 'copy')
  assert.equal(shortcut(k('=', 'Equal')), 'zoomIn')
  assert.equal(shortcut(k('+', 'Equal')), 'zoomIn')
  assert.equal(shortcut(k('-', 'Minus')), 'zoomOut')
  assert.equal(shortcut(k('0', 'Digit0')), 'zoomReset')
  assert.equal(shortcut(k('v', 'KeyV')), 'native')
  assert.equal(shortcut(k('q', 'KeyQ')), 'native')
})

test('keys without Cmd go to xterm.js, Ctrl keys included', () => {
  assert.equal(shortcut(k('c', 'KeyC', false)), null)
  assert.equal(shortcut(k('k', 'KeyK', false)), null)
})

test('a non-Latin layout follows the physical key', () => {
  assert.equal(shortcut(k('л', 'KeyK')), 'clear')
  assert.equal(shortcut(k('с', 'KeyC')), 'copy')
  assert.equal(shortcut(k('м', 'KeyV')), 'native')
})

test('a Latin layout follows the character (Dvorak Cmd+K is the key labelled K)', () => {
  assert.equal(shortcut(k('k', 'KeyV')), 'clear')
})
