// Keys in a view: an app chord the view did not declare goes to the window; a declared one stays with the page.

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { matches } from '../../view/src/keys.ts'
import { harness, INIT } from './view-harness.ts'

describe('keys in a view', () => {
  it('an_app_chord_is_forwarded_a_declared_one_is_not', async () => {
    const h = harness()
    h.givePort()
    h.send(INIT)
    await h.view.ready
    const got: string[] = []
    h.view.onKey((c) => void got.push(c.code))
    const app = h.key({ code: 'KeyP', key: 'P', ctrlKey: true, shiftKey: true })
    assert.deepEqual(await h.next(), { t: 'key', chord: INIT.keys.app[0] })
    assert.equal(app.prevented, true)
    h.key({ code: 'KeyS', key: 's', ctrlKey: true })
    assert.deepEqual(got, ['KeyS'])
    h.key({ code: 'KeyQ', key: 'q', ctrlKey: true })
    assert.equal(h.pending(), 0, 'neither: nothing is sent')
    h.close()
  })

  it('a letter chord goes by the letter typed, else by its place', () => {
    const chord = { code: 'KeyP', ctrl: true, alt: false, shift: false, meta: false }
    const base = { ctrlKey: true, altKey: false, shiftKey: false, metaKey: false }
    assert.ok(matches(chord, { ...base, code: 'KeyR', key: 'p' }), 'Dvorak: the P letter on the R place')
    assert.ok(matches(chord, { ...base, code: 'KeyP', key: 'з' }), 'a Russian layout: the place')
    assert.ok(!matches(chord, { ...base, code: 'KeyP', key: 'l' }), 'another Latin letter on the place')
    assert.ok(!matches(chord, { ...base, ctrlKey: false, code: 'KeyP', key: 'p' }), 'modifiers must be equal')
    const f5 = { code: 'F5', ctrl: false, alt: false, shift: false, meta: false }
    assert.ok(matches(f5, { ...base, ctrlKey: false, code: 'F5', key: 'F5' }))
  })
})
