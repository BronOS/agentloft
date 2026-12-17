import type { Shortcut } from '@agentloft/sdk/protocol.gen.ts'
import { parse, type Where } from '@agentloft/sdk/keymap.ts'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ShortcutField, verdict } from './ShortcutField.tsx'

afterEach(cleanup)

const sc = (c: string): Shortcut => parse(c)
const QUICK = { entry: 'quick', shortcut: sc('Ctrl+Backquote') }
const linux: Where = { mac: false, desktop: true, preset: 'ctrl', otherPreset: 'cmd', entries: [QUICK], overlay: 'none' }
const mac: Where = { ...linux, mac: true, preset: 'cmd', otherPreset: 'ctrl' }
const labels: Record<string, string> = { quick: 'Quick terminal', lazygit: 'lazygit', logs: 'Logs' }
const labelOf = (id: string) => labels[id] ?? id
const one = (c: string, w = linux) => verdict(sc(c), w, { self: 'new', labelOf })
const titles = (v: ReturnType<typeof verdict>) => v.notes.map((n) => `${n.tone}: ${n.title}`)

describe('a shortcut tells its conflicts', () => {
  it('Space, a bare key, Ctrl+C, D or Z and another entry’s key turn Save off', () => {
    expect(one('Space')).toMatchObject({ block: true, notes: [{ tone: 'error', title: 'Space alone is never a shortcut' }] })
    expect(one('KeyG')).toMatchObject({ block: true, notes: [{ title: 'G alone would stop you typing it' }] })
    expect(one('Shift+KeyG')).toMatchObject({ block: true, notes: [{ title: 'Shift+G alone would stop you typing it' }] })
    for (const k of ['C', 'D', 'Z']) {
      expect(one(`Ctrl+Key${k}`)).toMatchObject({ block: true, notes: [{ tone: 'error', title: `Ctrl+${k} always reaches the program` }] })
    }
    const taken = one('Ctrl+Backquote')
    expect(taken.block).toBe(true)
    expect(titles(taken)).toContain('error: Ctrl+` is “Quick terminal”’s')
    // ⌘ is not stored where it is not the main key.
    expect(one('Meta+KeyL').block).toBe(true)
  })

  it('a core, plain Ctrl or browser key only warns', () => {
    const core = one('Ctrl+Shift+KeyD')
    expect(core.block).toBe(false)
    expect(titles(core)).toContain('warn: Ctrl+Shift+D is “Split right”')
    const ctrl = one('Ctrl+KeyR')
    expect(ctrl.block).toBe(false)
    expect(ctrl.notes[0]).toMatchObject({ tone: 'warn', title: 'Programs will no longer get Ctrl+R' })
    expect(ctrl.notes[0]!.text).toContain('searches the history')
    const kept = one('Ctrl+KeyN')
    expect(kept.block).toBe(false)
    expect(titles(kept)).toContain('info: A browser keeps Ctrl+N')
    expect(one('Ctrl+Alt+KeyG')).toEqual({ block: false, notes: [] })
  })

  it('records what is pressed, in this device’s words, and says when it is free', () => {
    const onChange = vi.fn()
    const { rerender } = render(<ShortcutField value={null} onChange={onChange} where={linux} verdict={{ block: false, notes: [] }} />)
    const field = screen.getByRole('button', { name: 'Shortcut' })
    fireEvent.keyDown(field, { code: 'ControlLeft', key: 'Control', ctrlKey: true })
    expect(onChange).not.toHaveBeenCalled()
    fireEvent.keyDown(field, { code: 'KeyG', key: 'g', ctrlKey: true, altKey: true })
    expect(onChange).toHaveBeenLastCalledWith(sc('Ctrl+Alt+KeyG'))
    // A Russian layout records the same place.
    fireEvent.keyDown(field, { code: 'KeyG', key: 'п', ctrlKey: true, altKey: true })
    expect(onChange).toHaveBeenLastCalledWith(sc('Ctrl+Alt+KeyG'))
    rerender(<ShortcutField value={sc('Ctrl+Alt+KeyG')} onChange={onChange} where={linux} verdict={{ block: false, notes: [] }} />)
    expect(field.textContent).toBe('Ctrl+Alt+G')
    expect(screen.getByText('Ctrl+Alt+G is free')).toBeTruthy()
    fireEvent.keyDown(field, { code: 'Backspace', key: 'Backspace' })
    expect(onChange).toHaveBeenLastCalledWith(null)
  })
})

describe('a shortcut tells its other devices', () => {
  it('a key that clashes only on the other kind of device warns and names it', () => {
    const v = verdict(sc('Meta+KeyL'), mac, { self: 'new', labelOf })
    expect(v.block).toBe(false)
    expect(v.notes).toEqual([
      {
        tone: 'warn',
        title: 'On Linux and other computers',
        text: 'With the Ctrl keys this is Ctrl+L, which clears the screen in a shell.',
      },
    ])
    // ⌘D on a Mac is no key under the Ctrl keys: told, not refused.
    const d = verdict(sc('Meta+KeyD'), mac, { self: 'new', labelOf })
    expect(d.block).toBe(false)
    expect(d.notes.map((n) => n.text)).toContain('With the Ctrl keys this is Ctrl+D, which always reaches the program: there this entry has no key.')
  })

  it('a stored ⌘ shows as this device’s main key', () => {
    render(<ShortcutField value={sc('Meta+KeyL')} onChange={vi.fn()} where={linux} verdict={{ block: false, notes: [] }} />)
    expect(screen.getByRole('button', { name: 'Shortcut' }).textContent).toBe('Ctrl+L')
    cleanup()
    render(<ShortcutField value={sc('Meta+KeyL')} onChange={vi.fn()} where={mac} verdict={{ block: false, notes: [] }} />)
    expect(screen.getByRole('button', { name: 'Shortcut' }).textContent).toBe('⌘L')
  })
})
