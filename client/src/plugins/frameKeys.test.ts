import { appKeys, parse } from '@agentloft/sdk/keymap.ts'
import { afterEach, describe, expect, it } from 'vitest'
import { forwardedChord, listen, setWhere, where } from '../keys.ts'
import { pageKeys } from './frameKeys.ts'

const k = parse

describe('the keys a page keeps', () => {
  it('an_override_beats_a_declared_chord', () => {
    // The page declared ⌃⌥N and ⌘K; the person gave ⌃⌥N to a plugin command, and ⌘K is not the app's.
    const keys = pageKeys([k('Meta+KeyT')], [k('Ctrl+Alt+KeyN')], [k('Ctrl+Alt+KeyN'), k('Meta+KeyK')])
    expect(keys.declared).toEqual([k('Meta+KeyK')])
    expect(keys.app).toEqual([k('Meta+KeyT'), k('Ctrl+Alt+KeyN')])
  })

  it('an app key is never one the page keeps', () => {
    const w = { ...where(), mac: true, desktop: true, preset: 'cmd' as const }
    const app = appKeys(w)
    expect(app).toContainEqual(k('Shift+Meta+KeyP'))
    expect(pageKeys(app, [], [k('Shift+Meta+KeyP')]).declared).toEqual([])
  })
})

describe('a chord a page forwarded', () => {
  let off: (() => void) | null = null
  afterEach(() => {
    off?.()
    off = null
  })

  it('acts as the same keys pressed in the window', () => {
    setWhere({ mac: true, desktop: true, preset: 'cmd', otherPreset: 'ctrl', overlay: 'none' })
    const ran: string[] = []
    off = listen(
      () => ({ palette: () => void ran.push('palette') }) as never,
      () => {},
    )
    expect(forwardedChord(k('Shift+Meta+KeyP'))).toEqual({ kind: 'command', id: 'palette' })
    expect(ran).toEqual(['palette'])
    // A chord that is not the app's does nothing.
    expect(forwardedChord(k('Meta+KeyK'))).toBeNull()
  })

  it('does nothing while no window listens', () => {
    expect(forwardedChord(k('Shift+Meta+KeyP'))).toBeNull()
  })
})
