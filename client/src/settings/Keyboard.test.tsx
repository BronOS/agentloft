import type { MenuEntry, Settings, Shortcut } from '@agentloft/sdk/protocol.gen.ts'
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { renderInApp } from '../../test/app.tsx'
import { setWhere, where } from '../keys.ts'
import { own, setOwn } from '../own.ts'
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
  askBeforeClose: 'whenRunning',
  closeButton: 'left',
  overlaySize: 90, browserPlace: 'panel', browserHome: '', roomMemberPlace: 'group', roomPauseAfter: 100,
  keyPreset: { mac: 'cmd', other: 'ctrl' },
  whenAppQuits: 'keep',
  pluginIndex: 'https://github.com/BronOS/agentloft-plugins',
  pluginKeys: [],
  newTabDismissed: [],
}

const rowOf = (label: string) => screen.getAllByText(label, { selector: '.kb-row > span:first-child, .kb-row > span:first-child *' })[0]!.closest('.kb-row') as HTMLElement
const kbds = (el: HTMLElement) => [...el.querySelectorAll('kbd')].map((k) => k.textContent)

describe('the scheme is this client’s', () => {
  it('a Mac starts with ⌘ keys', async () => {
    setWhere({ mac: true })
    renderInApp(<Keyboard />, { settings: base })
    // One scheme: this computer's.
    expect(screen.getAllByRole('combobox')).toHaveLength(1)
    const mine = screen.getByRole('combobox', { name: 'Scheme' }) as HTMLSelectElement
    expect(mine.value).toBe('cmd')
    expect([...mine.options].map((o) => o.textContent)).toEqual(['⌘ keys · default', 'Ctrl keys', 'Ctrl+Shift keys'])
    await act(async () => fireEvent.change(mine, { target: { value: 'ctrlShift' } }))
    expect(own().preset).toBe('ctrlShift')
  })

  it('elsewhere it starts with Ctrl keys, and the ones it takes are told', async () => {
    setWhere({ mac: false })
    renderInApp(<Keyboard />, { settings: base })
    expect(screen.getAllByRole('combobox')).toHaveLength(1)
    const mine = screen.getByRole('combobox', { name: 'Scheme' }) as HTMLSelectElement
    expect(mine.value).toBe('ctrl')
    expect([...mine.options].map((o) => o.textContent)).toEqual(['⌘ keys', 'Ctrl keys · default', 'Ctrl+Shift keys'])
    expect(screen.getByText('This scheme takes 10 Ctrl keys from programs')).toBeTruthy()
    expect(screen.getByText(/Ctrl\+T, Ctrl\+W, Ctrl\+J, Ctrl\+O, Ctrl\+1…9, Ctrl\+,, Ctrl\+\., Ctrl\+=, Ctrl\+-, Ctrl\+0 go to agentloft/)).toBeTruthy()
    await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Use Ctrl+Shift' })))
    expect(own().preset).toBe('ctrlShift')
    // A Mac's scheme is not on this computer's page: a Mac keeps its own.
    expect(screen.queryByRole('combobox', { name: /Mac/ })).toBeNull()
  })

  it('Ctrl+Shift takes none', () => {
    setWhere({ mac: false })
    renderInApp(<Keyboard />, { settings: base, own: { preset: 'ctrlShift' } })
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
    expect(kbds(rowOf('Move the pane left, right, up or down in its split'))).toEqual(['⌥⇧⌘←→↑↓', '⌃⌥⇧⌘←→↑↓'])
    expect(kbds(rowOf('Hide or show the overlays'))).toEqual(['⌃`'])
    expect(kbds(rowOf('Text bigger, smaller, back to normal'))).toEqual(['⌘=', '⌘-', '⌘0'])
    cleanup()
    // Under Ctrl+Shift a browser has no stand-in for the New tab menu: the button only.
    setWhere({ mac: false })
    renderInApp(<Keyboard />, { settings: base, own: { preset: 'ctrlShift' } })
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
      renderInApp(<Keyboard />, { settings: { ...base, newTabMenu: menu }, own: { preset } })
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

const section = () => screen.getByRole('region', { name: 'From plugins' })

describe('From plugins', () => {
  beforeEach(() => {
    HTMLDialogElement.prototype.showModal ??= function (this: HTMLDialogElement) {
      this.setAttribute('open', '')
    }
    HTMLDialogElement.prototype.close ??= function (this: HTMLDialogElement) {
      this.removeAttribute('open')
    }
  })
  const plugins = [{ id: 'dev.x.notes', name: 'Field notes' }, { id: 'dev.x.review', name: 'Reviewer' }] as never
  const actions = [
    { plugin: 'dev.x.notes', action: 'new', label: 'New note', place: 'palette', targets: [{ target: { project: 'p1' } }] },
    { plugin: 'dev.x.review', action: 'review', label: 'Review the diff', place: 'palette', targets: [] },
    { plugin: 'dev.x.review', action: 'hover', label: 'Not in the palette', place: 'terminalHover', targets: [] },
  ] as never
  const keyed = { pluginKeys: [{ plugin: 'dev.x.notes', action: 'new', shortcut: sc('KeyN', { ctrl: true, alt: true }) }] }

  it('lists each palette command once, with the key the person gave it or none', () => {
    setWhere({ mac: false })
    renderInApp(<Keyboard />, { settings: base, own: keyed, plugins, actions })
    const rows = [...section().querySelectorAll('.kb-row')].map((r) => r.textContent)
    expect(rows).toEqual(['Field notes › New noteCtrl+Alt+NChange', 'Reviewer › Review the diffno keyAdd a key'])
  })

  it('Add a key records a chord and saves it in pluginKeys', async () => {
    setWhere({ mac: false })
    renderInApp(<Keyboard />, { settings: base, own: keyed, plugins, actions })
    fireEvent.click(within(section()).getByRole('button', { name: 'Add a key to Reviewer › Review the diff' }))
    const rec = screen.getByRole('button', { name: /^Key/ })
    fireEvent.keyDown(rec, { code: 'KeyR', key: 'r', ctrlKey: true, altKey: true })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await act(async () => {})
    expect(own().pluginKeys).toEqual([...keyed.pluginKeys, { plugin: 'dev.x.review', action: 'review', shortcut: sc('KeyR', { ctrl: true, alt: true }) }])
  })

  it('a core key, or another command’s, cannot be saved', () => {
    setWhere({ mac: false })
    renderInApp(<Keyboard />, { settings: base, own: keyed, plugins, actions })
    fireEvent.click(within(section()).getByRole('button', { name: 'Add a key to Reviewer › Review the diff' }))
    const rec = screen.getByRole('button', { name: /^Key/ })
    const save = screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement
    fireEvent.keyDown(rec, { code: 'KeyT', key: 't', ctrlKey: true })
    expect(save.disabled).toBe(true)
    expect(screen.getByText('Ctrl+T is “New tab”')).toBeTruthy()
    fireEvent.keyDown(rec, { code: 'KeyN', key: 'n', ctrlKey: true, altKey: true })
    expect(save.disabled).toBe(true)
    expect(screen.getByText('Ctrl+Alt+N is “Field notes › New note”’s')).toBeTruthy()
  })

  it('Change, then Clear, takes the key away', async () => {
    setWhere({ mac: false })
    renderInApp(<Keyboard />, { settings: base, own: keyed, plugins, actions })
    fireEvent.click(within(section()).getByRole('button', { name: 'Change the key of Field notes › New note' }))
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await act(async () => {})
    expect(own().pluginKeys).toEqual([])
  })
})

const change = async (label: string) => {
  await act(async () => fireEvent.click(screen.getByRole('button', { name: `Change: ${label}` })))
  return screen.getByRole('dialog', { name: label })
}
const press = (d: HTMLElement, code: string, mods: object, key = code) => act(async () => void fireEvent.keyDown(within(d).getByRole('button', { name: /^Key/ }), { code, key, ...mods }))
const click = (name: string | RegExp) => act(async () => void fireEvent.click(screen.getByRole('button', { name })))
const optCmd = (code: string) => sc(code, { alt: true, meta: true })

describe('a command’s own key', () => {
  beforeEach(() => {
    localStorage.clear()
    setOwn({ commandKeys: {} })
    setWhere({ mac: true, desktop: true, preset: 'cmd', otherPreset: 'ctrl' })
    setOwn({ preset: 'cmd' })
  })
  const MOVE = 'Move the pane left, right, up or down in its split'
  const FOCUS = 'Focus the pane left, right, above or below'

  it('is recorded, shown as the person’s, and goes back to the default', async () => {
    renderInApp(<Keyboard />, { settings: base })
    let d = await change('Left panel')
    await press(d, 'KeyL', { ctrlKey: true, metaKey: true })
    expect(within(d).getByText('⌃⌘L is free')).toBeTruthy()
    await click('Save')
    expect(own().commandKeys).toEqual({ leftPanel: sc('KeyL', { ctrl: true, meta: true }) })
    expect(kbds(rowOf('Left panel'))).toEqual(['⌃⌘L'])
    expect(rowOf('Left panel').textContent).toContain('Yours. The default is ⌘B')
    expect(screen.getByText('1 key is your own')).toBeTruthy()
    d = await change('Left panel')
    await click('Default ⌘B')
    await click('Save')
    expect(own().commandKeys).toEqual({})
  })

  it('the four arrows change together, and are taken from the command that had them', async () => {
    renderInApp(<Keyboard />, { settings: base })
    const d = await change(MOVE)
    await press(d, 'KeyJ', { ctrlKey: true, metaKey: true })
    expect(within(d).getByText('Press an arrow with them')).toBeTruthy()
    expect((within(d).getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true)
    await press(d, 'ArrowUp', { altKey: true, metaKey: true })
    expect(within(d).getByText(`⌥⌘←→↑↓ is “${FOCUS}” now`)).toBeTruthy()
    await click('Take it')
    expect(own().commandKeys).toEqual({ moveLeft: optCmd('ArrowLeft'), moveRight: optCmd('ArrowRight'), moveUp: optCmd('ArrowUp'), moveDown: optCmd('ArrowDown') })
    // A Mac's browser keeps ⌥⌘← and ⌥⌘→, so there the row has the other two, and Focus its stand-in.
    expect(kbds(rowOf(MOVE))).toEqual(['⌥⌘←→↑↓', '⌥⌘↑↓'])
    expect(kbds(rowOf(FOCUS))).toEqual(['⌃⌥⌘←→↑↓'])
    expect(rowOf(FOCUS).textContent).toContain(`“${MOVE}” has ⌥⌘←→↑↓`)
    // Reset gives both back.
    await click('Reset all…')
    await click('Reset all')
    expect(own().commandKeys).toEqual({})
    expect(kbds(rowOf(FOCUS))).toEqual(['⌥⌘←→↑↓', '⌃⌥⌘←→↑↓'])
  })

  it('one own key taken from another leaves that one with none', async () => {
    renderInApp(<Keyboard />, { settings: base })
    act(() => setOwn({ commandKeys: { leftPanel: sc('KeyL', { meta: true }) } }))
    const d = await change('Bottom panel')
    await press(d, 'KeyL', { metaKey: true })
    await click('Take it')
    expect(own().commandKeys).toEqual({ leftPanel: null, bottomPanel: sc('KeyL', { meta: true }) })
  })

  it('can be none; a letter alone, Ctrl+C and macOS’s own are refused', async () => {
    renderInApp(<Keyboard />, { settings: base })
    const d = await change('Settings')
    const save = () => (within(d).getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled
    for (const [code, mods] of [['KeyG', {}], ['KeyC', { ctrlKey: true }], ['KeyQ', { metaKey: true }]] as const) {
      await press(d, code, mods, 'x')
      expect(save(), code).toBe(true)
      expect(within(d).getAllByRole('alert')).toHaveLength(1)
    }
    await click('No key')
    await click('Save')
    expect(own().commandKeys).toEqual({ settings: null })
    expect(rowOf('Settings').textContent).toContain('no key')
  })

  it('tells of an entry and a plugin’s command it wins over', async () => {
    setWhere({ plugins: [{ plugin: 'dev.x.notes', action: 'new', shortcut: sc('KeyG', { meta: true }) }] })
    renderInApp(<Keyboard />, { settings: { ...base, newTabMenu: [entry('e1', 'Shell', sc('KeyG', { meta: true })), ...base.newTabMenu.slice(1)] } })
    const d = await change('Settings')
    await press(d, 'KeyG', { metaKey: true })
    expect(within(d).getByText('⌘G is “Shell” in the New tab menu')).toBeTruthy()
    expect(within(d).getByText('⌘G is “dev.x.notes › new”’s')).toBeTruthy()
    expect((within(d).getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(false)
    setWhere({ plugins: [] })
  })
})
