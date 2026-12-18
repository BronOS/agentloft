import type { MenuEntry, Settings, Shortcut } from '@agentloft/sdk/protocol.gen.ts'
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { renderInApp } from '../../test/app.tsx'
import { setWhere, where } from '../keys.ts'
import { Keyboard } from './Keyboard.tsx'

const start = where()
beforeEach(() => setWhere(start))
afterEach(cleanup)

const sc = (code: string, mods: Partial<Shortcut> = {}): Shortcut => ({ code, ctrl: false, alt: false, shift: false, meta: false, ...mods })
const entry = (id: string, label: string, shortcut?: Shortcut, place: MenuEntry['place'] = 'tab'): MenuEntry => ({
  id,
  label,
  launch: { kind: 'shell' },
  scope: 'all',
  place,
  ...(shortcut ? { shortcut } : {}),
})

const base: Settings = {
  theme: 'hearth',
  scheme: 'system',
  termFont: 'Menlo',
  termSize: 13,
  cursorBlink: false,
  newTabMenu: [entry('e1', 'Shell'), entry('quick', 'Quick terminal', sc('Backquote', { ctrl: true }), 'overlay')],
  newTabDefault: 'e1',
  switchToOpened: true,
  closeOnExit: 'success',
  overlaySize: 90,
  keyPreset: { mac: 'cmd', other: 'ctrl' },
  whenAppQuits: 'keep',
  pluginIndex: 'https://github.com/BronOS/agentloft-plugins',
  pluginKeys: [],
}

const rowOf = (label: string) => screen.getAllByText(label, { selector: '.kb-row > span:first-child, .kb-row > span:first-child *' })[0]!.closest('.kb-row') as HTMLElement
const kbds = (el: HTMLElement) => [...el.querySelectorAll('kbd')].map((k) => k.textContent)

describe('the scheme is this kind of device’s', () => {
  it('on a Mac it changes only keyPreset.mac', async () => {
    setWhere({ mac: true })
    const { calls } = renderInApp(<Keyboard />, { settings: base })
    // One scheme: this computer's.
    expect(screen.getAllByRole('combobox')).toHaveLength(1)
    const mine = screen.getByRole('combobox', { name: 'Scheme on this computer' }) as HTMLSelectElement
    expect(mine.value).toBe('cmd')
    expect([...mine.options].map((o) => o.textContent)).toEqual(['⌘ keys · default', 'Ctrl keys', 'Ctrl+Shift keys'])
    await act(async () => fireEvent.change(mine, { target: { value: 'ctrlShift' } }))
    expect(calls).toContainEqual({ method: 'settings.set', params: { key: 'keyPreset', value: { mac: 'ctrlShift', other: 'ctrl' } } })
  })

  it('elsewhere it changes only keyPreset.other, and the Ctrl keys it takes are told', async () => {
    setWhere({ mac: false })
    const { calls } = renderInApp(<Keyboard />, { settings: base })
    expect(screen.getAllByRole('combobox')).toHaveLength(1)
    const mine = screen.getByRole('combobox', { name: 'Scheme on this computer' }) as HTMLSelectElement
    expect(mine.value).toBe('ctrl')
    expect([...mine.options].map((o) => o.textContent)).toEqual(['⌘ keys', 'Ctrl keys · default', 'Ctrl+Shift keys'])
    expect(screen.getByText('This scheme takes 9 Ctrl keys from programs')).toBeTruthy()
    expect(screen.getByText(/Ctrl\+T, Ctrl\+W, Ctrl\+J, Ctrl\+O, Ctrl\+1…9, Ctrl\+,, Ctrl\+=, Ctrl\+-, Ctrl\+0 go to agentloft/)).toBeTruthy()
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Use Ctrl+Shift' })))
    expect(calls).toContainEqual({ method: 'settings.set', params: { key: 'keyPreset', value: { mac: 'cmd', other: 'ctrlShift' } } })
    // A Mac's scheme is not on this computer's page: a Mac keeps its own.
    expect(screen.queryByRole('combobox', { name: /Mac/ })).toBeNull()
  })

  it('Ctrl+Shift takes none', () => {
    setWhere({ mac: false })
    renderInApp(<Keyboard />, { settings: { ...base, keyPreset: { mac: 'cmd', other: 'ctrlShift' } } })
    expect(screen.queryByText(/Ctrl keys from programs/)).toBeNull()
  })
})

describe('the page is the table', () => {
  it('every command with its key and the browser’s', () => {
    setWhere({ mac: true })
    renderInApp(<Keyboard />, { settings: base })
    for (const area of ['Tabs', 'Splits', 'Panels and overlays', 'App', 'In a terminal']) {
      expect(screen.getByRole('region', { name: area })).toBeTruthy()
    }
    expect(kbds(rowOf('New tab'))).toEqual(['⌘T', '⌥⌘T'])
    expect(kbds(rowOf('Open the New tab menu'))).toEqual(['⇧⌘T', '⌥⇧⌘T'])
    expect(kbds(rowOf('Switch tab'))).toEqual(['⌃Tab', '⌃⇧]'])
    expect(kbds(rowOf('Split right'))).toEqual(['⇧⌘D'])
    expect(within(rowOf('Split right')).getByText('same')).toBeTruthy()
    expect(kbds(rowOf('Go to project 1 … 9'))).toEqual(['⌘1…9'])
    expect(kbds(rowOf('Focus the pane left, right, above or below'))).toEqual(['⌥⌘←→↑↓', '⌃⌥⌘←→↑↓'])
    expect(kbds(rowOf('Hide or show the overlays'))).toEqual(['⌃`'])
    expect(kbds(rowOf('Text bigger, smaller, back to normal'))).toEqual(['⌘=', '⌘-', '⌘0'])
    cleanup()
    // Under Ctrl+Shift a browser has no stand-in for the New tab menu: the button only.
    setWhere({ mac: false })
    renderInApp(<Keyboard />, { settings: { ...base, keyPreset: { mac: 'cmd', other: 'ctrlShift' } } })
    expect(within(rowOf('Open the New tab menu')).getByText('button only')).toBeTruthy()
    expect(kbds(rowOf('Close tab'))).toEqual(['Ctrl+Shift+W', 'Ctrl+Alt+Shift+W'])
  })

  it('the entries that lose are told', () => {
    setWhere({ mac: false })
    const menu = [
      ...base.newTabMenu,
      entry('logs', 'Logs', sc('KeyJ', { meta: true }), 'bottom'),
      entry('git', 'lazygit', sc('KeyG', { ctrl: true, alt: true }), 'overlay'),
    ]
    renderInApp(<Keyboard />, { settings: { ...base, newTabMenu: menu } })
    const logs = rowOf('Logs')
    expect(logs.querySelector('.keys.lost')).toBeTruthy()
    expect(within(logs).getByText('Not used here')).toBeTruthy()
    expect(within(logs).getByText('Bottom panel already uses Ctrl+J.')).toBeTruthy()
    const git = rowOf('lazygit')
    expect(git.querySelector('.keys.lost')).toBeNull()
    expect(kbds(git)).toEqual(['Ctrl+Alt+G'])
  })
})

describe('an entry’s key is told in this device’s words', () => {
  const menu = [...base.newTabMenu, entry('l', 'Logs', sc('KeyL', { meta: true })), entry('d', 'Deploy', sc('KeyD', { meta: true }))]
  const TAKES = 'Programs lose it'
  const LOST = 'Not used here'
  const cases: [boolean, 'cmd' | 'ctrl' | 'ctrlShift', string, string | null, string, string | null][] = [
    // mac, preset, ⌘L shown, ⌘L flag and why, ⌘D shown, ⌘D flag and why
    [true, 'cmd', '⌘L', null, '⌘D', null],
    [false, 'ctrl', 'Ctrl+L', `${TAKES}|Programs in the terminal no longer get Ctrl+L (in a shell it clears the screen).`, 'Ctrl+D', `${LOST}|Ctrl+D always goes to the program, so this entry has no key here.`],
    [false, 'ctrlShift', 'Ctrl+Shift+L', null, 'Ctrl+Shift+D', `${LOST}|Split right already uses Ctrl+Shift+D.`],
    [true, 'ctrl', '⌃L', `${TAKES}|Programs in the terminal no longer get ⌃L (in a shell it clears the screen).`, '⌃D', `${LOST}|⌃D always goes to the program, so this entry has no key here.`],
  ]
  for (const [mac, preset, l, lFlag, d, dFlag] of cases) {
    it(`${mac ? 'a Mac' : 'Linux'} under ${preset}`, () => {
      setWhere({ mac })
      const keyPreset = mac ? { mac: preset, other: 'ctrl' as const } : { mac: 'cmd' as const, other: preset }
      renderInApp(<Keyboard />, { settings: { ...base, newTabMenu: menu, keyPreset } })
      expect(kbds(rowOf('Logs'))).toEqual([l])
      expect(kbds(rowOf('Deploy'))).toEqual([d])
      const flag = (label: string) => {
        const chip = rowOf(label).querySelector('.conf')?.textContent
        return chip ? `${chip}|${rowOf(label).querySelector('small.why')?.textContent}` : null
      }
      expect(flag('Logs')).toBe(lFlag)
      expect(flag('Deploy')).toBe(dFlag)
    })
  }
})
