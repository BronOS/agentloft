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

  it('runs only a command that moves around or opens core’s own dialog: never one that starts or ends a program', () => {
    setWhere({
      mac: true,
      desktop: true,
      preset: 'cmd',
      otherPreset: 'ctrl',
      overlay: 'none',
      // A New tab menu entry with a shortcut (one that may start an agent), and a plugin action's key.
      entries: [{ entry: 'agent', shortcut: k('Alt+Meta+KeyA') }],
      plugins: [{ plugin: 'dev.x.review', action: 'next', shortcut: k('Alt+Meta+KeyN') }],
    })
    const ran: string[] = []
    const run = (id: string) => () => void ran.push(id)
    off = listen(
      () => ({ newTab: run('newTab'), closeTab: run('closeTab'), splitRight: run('splitRight'), splitDown: run('splitDown'), nextTab: run('nextTab'), openProject: run('openProject') }) as never,
      (id) => void ran.push(`entry ${id}`),
      (p) => void ran.push(`plugin ${p.action}`),
    )
    for (const c of ['Meta+KeyT', 'Meta+KeyW', 'Shift+Meta+KeyD', 'Alt+Shift+Meta+KeyD', 'Alt+Meta+KeyA', 'Alt+Meta+KeyN']) expect(forwardedChord(k(c)), c).toBeNull()
    expect(ran).toEqual([])
    // Moving to the next tab, or core's own dialog where the person acts again, still works from a page.
    expect(forwardedChord(k('Ctrl+Tab'))).toEqual({ kind: 'command', id: 'nextTab' })
    expect(forwardedChord(k('Meta+KeyO'))).toEqual({ kind: 'command', id: 'openProject' })
    expect(ran).toEqual(['nextTab', 'openProject'])
    setWhere({ entries: [], plugins: [] })
  })

  it('does nothing while no window listens', () => {
    expect(forwardedChord(k('Shift+Meta+KeyP'))).toBeNull()
  })
})
