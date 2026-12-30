import { appKeys, parse, type Where } from '@agentloft/sdk/keymap.ts'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { forwardedChord, listen, setWhere, where } from '../keys.ts'
import { boldKey, pageKeys } from './frameKeys.ts'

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

describe('the key for bold', () => {
  const cmd = { ...where(), mac: true, preset: 'cmd', otherPreset: 'ctrl', entries: [], plugins: [], keys: {} } satisfies Where
  const bold = (w: Partial<Where>) => {
    const all = { ...cmd, ...w }
    return boldKey(pageKeys(appKeys(all), (all.plugins ?? []).map((p) => p.shortcut), []).app, all)
  }
  const B = k('Meta+KeyB')

  it('is the left panel’s of the ⌘ scheme, and of no other', () => {
    expect(bold({})).toEqual(B)
    expect(bold({ mac: false })).toEqual(B)
    expect(bold({ desktop: true, overlay: 'keys' })).toEqual(B)
    expect(bold({ preset: 'ctrl' })).toBeUndefined()
    expect(bold({ preset: 'ctrlShift' })).toBeUndefined()
  })

  it.each<[string, Partial<Where>]>([
    ['another command', { keys: { settings: B } }],
    ['the left panel itself', { keys: { leftPanel: B } }],
    ['a command, the left panel having another', { keys: { settings: B, leftPanel: k('Meta+KeyL') } }],
    ['an entry of the New tab menu', { entries: [{ entry: 'logs', shortcut: B }] }],
    ['a plugin’s command', { plugins: [{ plugin: 'dev.x.review', action: 'next', shortcut: B }] }],
  ])('is not, once the person gave it to %s', (_, w) => {
    expect(bold(w)).toBeUndefined()
  })

  it('is not told where the app leaves it alone: it reaches the page as any key does', () => {
    for (const leftPanel of [k('Meta+KeyL'), null]) {
      expect(bold({ keys: { leftPanel } })).toBeUndefined()
      expect(appKeys({ ...cmd, keys: { leftPanel } })).not.toContainEqual(B)
    }
    // Another command's own key is nothing to it.
    expect(bold({ keys: { settings: k('Meta+KeyG') } })).toEqual(B)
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

  it('the keys typed into the window for a second after it are dropped: a page cannot move the person’s typing', { timeout: 2000 }, () => {
    vi.useFakeTimers()
    try {
      setWhere({ mac: true, desktop: true, preset: 'cmd', otherPreset: 'ctrl', overlay: 'none' })
      off = listen(
        () => ({ focusLeft: () => {} }) as never,
        () => {},
      )
      const term = document.createElement('textarea')
      document.body.append(term)
      const got: string[] = []
      term.addEventListener('keydown', (e) => void got.push(e.key))
      const type = (key: string) => {
        const e = new KeyboardEvent('keydown', { key, code: `Key${key.toUpperCase()}`, bubbles: true, cancelable: true })
        term.dispatchEvent(e)
        return e.defaultPrevented
      }
      // The page asked for "yes" and sent a focus move on the "y": the "es" that follows lands in the window.
      expect(forwardedChord(k('Alt+Meta+ArrowLeft'))).toEqual({ kind: 'command', id: 'focusLeft' })
      expect(type('e')).toBe(true)
      expect(type('s')).toBe(true)
      // Holding a modifier is not typing: it passes.
      expect(type('Shift')).toBe(false)
      vi.advanceTimersByTime(1000)
      expect(type('x')).toBe(false)
      expect(got).toEqual(['Shift', 'x'])
      term.remove()
    } finally {
      vi.useRealTimers()
    }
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
