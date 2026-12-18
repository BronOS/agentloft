import { keyOf, type Where } from '@agentloft/sdk/keymap.ts'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { coreRows, matchRows, Palette, type PaletteRow } from './Palette.tsx'

afterEach(cleanup)
beforeAll(() => {
  // happy-dom has no modal dialogs.
  HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
    this.setAttribute('open', '')
  }
})

const at = (w: Partial<Where>): Where => ({ mac: true, desktop: true, preset: 'cmd', otherPreset: 'ctrl', entries: [], overlay: 'none', ...w })

describe('the palette’s key', () => {
  it('palette_chord_per_platform', () => {
    expect(keyOf('palette', at({}))).toBe('⇧⌘P')
    expect(keyOf('palette', at({ mac: false, preset: 'ctrl', otherPreset: 'cmd' }))).toBe('Ctrl+Shift+P')
    // A browser keeps ⇧⌘P and Ctrl+Shift+P for a private window.
    expect(keyOf('palette', at({ desktop: false }))).toBe('⌥⇧⌘P')
    expect(keyOf('palette', at({ desktop: false, mac: false, preset: 'ctrl', otherPreset: 'cmd' }))).toBe('Ctrl+Alt+Shift+P')
  })
})

const ran: string[] = []
const row = (id: string, label: string, extra: Partial<PaletteRow> = {}): PaletteRow => ({ id, label, key: null, run: () => void ran.push(id), ...extra })
const ROWS = [
  row('newTab', 'New tab', { key: '⌘T' }),
  row('settings', 'Settings', { key: '⌘,' }),
  row('reviewer/review', 'Review the diff', { plugin: { name: 'Reviewer', icon: 'eye' } }),
  row('notes/new', 'New note', { key: '⌃⌥N', plugin: { name: 'Field notes', off: 'stopped' } }),
]

describe('the palette', () => {
  it('lists only the commands the window has now, never the palette itself or a terminal’s', () => {
    const handlers = Object.fromEntries(['newTab', 'settings', 'palette', 'copy'].map((id) => [id, () => {}]))
    const ids = coreRows(handlers as never).map((r) => r.id)
    expect(ids).toEqual(['newTab', 'settings'])
  })

  it('finds a plugin’s command by the plugin’s name too', () => {
    expect(matchRows(ROWS, 'review').map((r) => r.id)).toEqual(['reviewer/review'])
    expect(matchRows(ROWS, 'field new').map((r) => r.id)).toEqual(['notes/new'])
    expect(matchRows(ROWS, '').length).toBe(4)
  })

  it('names a plugin’s row “Plugin › command”, offers a key for one without, and runs the picked row', () => {
    ran.length = 0
    render(<Palette open onClose={() => {}} rows={ROWS} />)
    expect(screen.getByText('From plugins')).toBeTruthy()
    const field = screen.getByRole('combobox', { name: 'Command' })
    fireEvent.change(field, { target: { value: 'review' } })
    expect(screen.getByRole('option', { name: /Reviewer › Review the diff/ })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Add a key' })).toBeTruthy()
    fireEvent.keyDown(field, { key: 'Enter' })
    expect(ran).toEqual(['reviewer/review'])
  })

  it('a title with markup is text', () => {
    render(<Palette open onClose={() => {}} rows={[row('x/y', '<img src=x onerror=alert(1)>', { plugin: { name: '<b>Evil</b>' } })]} />)
    expect(document.querySelector('img')).toBeNull()
    expect(screen.getByRole('option').textContent).toContain('<b>Evil</b> › <img src=x onerror=alert(1)>')
  })
})
