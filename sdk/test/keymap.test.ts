// The command table and the key resolver: what each key press is under every preset, on a Mac or elsewhere, in a
// browser or the desktop app, and what an entry's shortcut clashes with.

import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import { COMMAND_IDS, COMMANDS, type CommandId, type Preset, type Shortcut } from '../src/commands.ts'
import {
  TAKEN,
  accelerator,
  appKeys,
  chord,
  conflicts,
  keyOf,
  parse,
  record,
  resolve,
  show,
  terminalKey,
  write,
  type Where,
  holderOf,
} from '../src/keymap.ts'

const PRESETS: Preset[] = ['cmd', 'ctrl', 'ctrlShift']
const QUICK_KEY: Shortcut = { code: 'Backquote', ctrl: true, alt: false, shift: false, meta: false }

function where(o: Partial<Where> = {}): Where {
  return {
    mac: false,
    desktop: true,
    preset: 'ctrl',
    otherPreset: 'cmd',
    entries: [{ entry: 'quick', shortcut: QUICK_KEY }],
    overlay: 'none',
    ...o,
  }
}

/** Where a command acts: the one for notes only over a file. */
const over = (id: CommandId, w: Where): Where => (id === 'fileNotes' ? { ...w, overlay: 'keys', notes: true } : w)

type Ev = Parameters<typeof resolve>[0]

/** A key press of a chord ("Ctrl+Shift+KeyA"), typing `key` (by default the US character). */
function press(c: string, key?: string, extra: Partial<Ev> = {}): Ev {
  const s = parse(c)
  const m = /^Key([A-Z])$|^Digit(\d)$/.exec(s.code)
  const us = m ? (m[1] ? (s.shift ? m[1] : m[1].toLowerCase()) : m[2]!) : s.code
  return {
    code: s.code,
    key: key ?? us,
    ctrlKey: s.ctrl,
    altKey: s.alt,
    shiftKey: s.shift,
    metaKey: s.meta,
    repeat: false,
    getModifierState: () => false,
    ...extra,
  }
}

const sc = (c: string): Shortcut => parse(c)
const cmd = (id: CommandId) => ({ kind: 'command', id })

// The Settings › Keyboard mock-up's table (docs/ux/screens/settings.html, CORE), in its own words: C Ctrl, A Alt,
// S Shift, M ⌘ (Super off a Mac). `b`: in a browser, where it differs; `bMac`: in a Mac's browser.
type Row = { k: [string | null, string | null, string | null]; b?: [string | null, string | null, string | null]; bMac?: [string | null] }
const same3 = (x: string): [string, string, string] => [x, x, x]
const MOCKUP: Record<Exclude<CommandId, 'overlays'>, Row> = {
  newTab: { k: ['M+T', 'C+T', 'C+S+T'], b: ['A+M+T', 'C+A+T', 'C+A+S+T'] },
  newTabMenu: { k: ['S+M+T', 'C+S+T', 'C+A+S+T'], b: ['A+S+M+T', 'C+A+S+T', null] },
  closeTab: { k: ['M+W', 'C+W', 'C+S+W'], b: ['A+M+W', 'C+A+W', 'C+A+S+W'] },
  nextTab: { k: same3('C+Tab'), b: same3('C+S+]') },
  previousTab: { k: same3('C+S+Tab'), b: same3('C+S+[') },
  searchTabs: { k: ['S+M+A', 'C+S+A', 'C+S+A'] },
  project1: { k: ['M+1', 'C+1', 'C+S+1'] },
  project2: { k: ['M+2', 'C+2', 'C+S+2'] },
  project3: { k: ['M+3', 'C+3', 'C+S+3'] },
  project4: { k: ['M+4', 'C+4', 'C+S+4'] },
  project5: { k: ['M+5', 'C+5', 'C+S+5'] },
  project6: { k: ['M+6', 'C+6', 'C+S+6'] },
  project7: { k: ['M+7', 'C+7', 'C+S+7'] },
  project8: { k: ['M+8', 'C+8', 'C+S+8'] },
  project9: { k: ['M+9', 'C+9', 'C+S+9'] },
  splitRight: { k: ['S+M+D', 'C+S+D', 'C+S+D'] },
  splitDown: { k: ['A+S+M+D', 'C+A+S+D', 'C+A+S+D'] },
  focusLeft: { k: ['A+M+←', 'C+A+←', 'C+A+←'], bMac: ['C+A+M+←'] },
  focusRight: { k: ['A+M+→', 'C+A+→', 'C+A+→'], bMac: ['C+A+M+→'] },
  focusUp: { k: ['A+M+↑', 'C+A+↑', 'C+A+↑'], bMac: ['C+A+M+↑'] },
  focusDown: { k: ['A+M+↓', 'C+A+↓', 'C+A+↓'], bMac: ['C+A+M+↓'] },
  moveLeft: { k: ['A+S+M+←', 'C+A+S+←', 'C+A+S+←'], bMac: ['C+A+S+M+←'] },
  moveRight: { k: ['A+S+M+→', 'C+A+S+→', 'C+A+S+→'], bMac: ['C+A+S+M+→'] },
  moveUp: { k: ['A+S+M+↑', 'C+A+S+↑', 'C+A+S+↑'], bMac: ['C+A+S+M+↑'] },
  moveDown: { k: ['A+S+M+↓', 'C+A+S+↓', 'C+A+S+↓'], bMac: ['C+A+S+M+↓'] },
  fileNotes: { k: ['A+M+M', 'C+A+M', 'C+A+M'] },
  leftPanel: { k: ['M+B', 'C+S+B', 'C+S+B'] },
  bottomPanel: { k: ['M+J', 'C+J', 'C+S+J'] },
  rightPanel: { k: ['A+M+B', 'C+A+B', 'C+A+S+B'] },
  settings: { k: ['M+,', 'C+,', 'C+S+,'] },
  openProject: { k: ['M+O', 'C+O', 'C+S+O'] },
  palette: { k: ['S+M+P', 'C+S+P', 'C+A+S+P'], b: ['A+S+M+P', 'C+A+S+P', 'C+A+S+P'] },
  pluginButtons: { k: ['M+.', 'C+.', 'C+S+.'] },
  copy: { k: ['M+C', 'C+S+C', 'C+S+C'] },
  paste: { k: ['M+V', 'C+S+V', 'C+S+V'] },
  clear: { k: ['M+K', 'C+S+K', 'C+S+K'] },
  bigger: { k: ['M+=', 'C+=', 'C+S+='] },
  smaller: { k: ['M+-', 'C+-', 'C+S+-'] },
  normal: { k: ['M+0', 'C+0', 'C+S+0'] },
}

const MOCK_CODES: Record<string, string> = {
  ',': 'Comma',
  '.': 'Period',
  '=': 'Equal',
  '-': 'Minus',
  '[': 'BracketLeft',
  ']': 'BracketRight',
  '`': 'Backquote',
  '←': 'ArrowLeft',
  '→': 'ArrowRight',
  '↑': 'ArrowUp',
  '↓': 'ArrowDown',
  Tab: 'Tab',
}

/** The mock-up's "S+M+T" as a shortcut. */
function mock(x: string): Shortcut {
  const parts = x.split('+')
  const k = parts.pop()!
  const code = /^[A-Z]$/.test(k) ? `Key${k}` : /^\d$/.test(k) ? `Digit${k}` : MOCK_CODES[k]!
  return { code, ctrl: parts.includes('C'), alt: parts.includes('A'), shift: parts.includes('S'), meta: parts.includes('M') }
}

describe('the command table', () => {
  it('the table is the mock-up’s', () => {
    for (const [id, row] of Object.entries(MOCKUP) as [Exclude<CommandId, 'overlays'>, Row][]) {
      PRESETS.forEach((preset, i) => {
        for (const mac of [true, false]) {
          for (const desktop of [true, false]) {
            const w = where({ preset, mac, desktop })
            const browser = !desktop && mac && row.bMac && i === 0 ? row.bMac[0] : !desktop && row.b ? row.b[i] : undefined
            const want = browser !== undefined ? browser : row.k[i]!
            const got = keyOf(id, w)
            assert.equal(got, want === null ? null : show(mock(want), w), `${id} ${preset} mac=${mac} desktop=${desktop}`)
          }
        }
      })
    }
    // The overlay key is the quick terminal's: Ctrl+` as seeded, in every preset.
    for (const preset of PRESETS) assert.equal(keyOf('overlays', where({ preset })), 'Ctrl+`')
    assert.deepEqual(new Set(Object.keys(MOCKUP)), new Set(COMMAND_IDS.filter((id) => id !== 'overlays')))
  })

  it('every chord is one command only, in each preset and host', () => {
    for (const preset of PRESETS) {
      for (const mac of [true, false]) {
        for (const desktop of [true, false]) {
          const w = where({ preset, mac, desktop })
          for (const id of COMMAND_IDS) {
            const k = keyOf(id, w)
            if (k === null || id === 'overlays') continue
            const c = COMMANDS[id]
            const own = (desktop ? c.keys[preset] : ((mac ? c.browserMac?.[preset] : undefined) ?? c.browser?.[preset] ?? c.keys[preset]))!
            assert.deepEqual(resolve(press(own), over(id, w)), cmd(id), `${id} ${preset} mac=${mac} desktop=${desktop}`)
          }
        }
      }
    }
  })

  it('both pairs that switch tabs are the app’s everywhere, and no key of the app is a program’s', () => {
    for (const preset of PRESETS) {
      for (const mac of [true, false]) {
        for (const desktop of [true, false]) {
          const w = where({ preset, mac, desktop })
          const what = `${preset} mac=${mac} desktop=${desktop}`
          for (const [k, id] of [['Ctrl+Tab', 'nextTab'], ['Ctrl+Shift+Tab', 'previousTab'], ['Ctrl+Shift+BracketRight', 'nextTab'], ['Ctrl+Shift+BracketLeft', 'previousTab']] as const) {
            assert.deepEqual(resolve(press(k), w), cmd(id), `${k} ${what}`)
          }
          const keys = appKeys({ ...w, notes: true }).map(write)
          assert.ok(keys.includes('Ctrl+Tab') && keys.includes('Ctrl+Shift+Tab'), what)
          for (const k of keys) assert.equal(terminalKey(press(k), { ...w, notes: true }), 'app', `${k} ${what}`)
          // A browser shows the pair it lets through; over an overlay they are its program's.
          assert.equal(keyOf('nextTab', w), show(desktop ? 'Ctrl+Tab' : 'Ctrl+Shift+BracketRight', w))
          assert.equal(terminalKey(press('Ctrl+Tab'), { ...w, overlay: 'keys' }), null)
        }
      }
    }
  })

  it('the keys a shell needs are free', () => {
    for (const preset of PRESETS) {
      for (const mac of [true, false]) {
        for (const desktop of [true, false]) {
          for (const overlay of ['none', 'keyless', 'keys'] as const) {
            const w = where({ preset, mac, desktop, overlay })
            for (const k of ['KeyC', 'KeyD', 'KeyZ']) {
              assert.equal(resolve(press(`Ctrl+${k}`), w), null, `${k} ${preset}`)
              assert.equal(terminalKey(press(`Ctrl+${k}`), w), null)
              // Under a Russian layout too.
              assert.equal(resolve(press(`Ctrl+${k}`, 'с'), w), null)
            }
          }
        }
      }
    }
  })

  it('each preset takes only what it says', () => {
    for (const preset of PRESETS) {
      const plain = new Set<string>()
      for (const c of Object.values(COMMANDS)) {
        const all = [c.keys[preset], c.browser?.[preset], c.browserMac?.[preset]]
        for (const k of all) {
          if (!k) continue
          const s = parse(k)
          if (s.ctrl && !s.alt && !s.shift && !s.meta) plain.add(write(s))
        }
      }
      // Ctrl+Tab in every preset; the quick terminal's Ctrl+` stays Ctrl+` under each.
      assert.deepEqual([...plain].sort(), [...TAKEN[preset], 'Ctrl+Tab'].sort(), preset)
      assert.deepEqual(chord(QUICK_KEY, preset), QUICK_KEY)
    }
    assert.deepEqual(TAKEN.cmd, [])
    assert.deepEqual(TAKEN.ctrlShift, [])
  })
})

describe('which key it is', () => {
  it('letters by name, the rest by place', () => {
    // A Russian layout: every core chord, typed with Cyrillic letters and other characters, is the same command.
    for (const preset of PRESETS) {
      for (const mac of [true, false]) {
        const w = where({ preset, mac })
        for (const id of COMMAND_IDS) {
          const k = COMMANDS[id].keys[preset]
          if (!k) continue
          const ru = /Key[A-Z]$/.test(k) ? 'ф' : 'ё'
          assert.deepEqual(resolve(press(k, ru), over(id, w)), cmd(id), `${id} ${preset}`)
        }
      }
    }
    // Dvorak types t at the place of K: ⌘T is that key; the T place (typing y) is not ⌘T.
    const mac = where({ mac: true, preset: 'cmd' })
    assert.deepEqual(resolve(press('Meta+KeyK', 't'), mac), cmd('newTab'))
    assert.equal(resolve(press('Meta+KeyT', 'y'), mac), null)
    // The rest by place: ⌘, under a layout that types another character there. A Latin letter there is that letter's
    // (Dvorak types w at the comma's place: ⌘W).
    assert.deepEqual(resolve(press('Meta+Comma', 'б'), mac), cmd('settings'))
    assert.deepEqual(resolve(press('Meta+Comma', 'w'), mac), cmd('closeTab'))
    assert.equal(resolve(press('Meta+KeyW', ','), mac), null)
    // AltGr types characters: never a command, with or without Ctrl and Alt set by it.
    const altGr = { getModifierState: (m: string) => m === 'AltGraph' }
    const linux = where({ preset: 'ctrl' })
    assert.equal(resolve(press('KeyQ', '@', altGr), linux), null)
    assert.equal(resolve(press('Ctrl+Alt+KeyB', '{', altGr), linux), null)
    assert.deepEqual(resolve(press('Ctrl+Alt+KeyB', 'b'), linux), cmd('rightPanel'))
    // A Mac's Option is Alt, whatever it types.
    assert.deepEqual(resolve(press('Alt+Meta+KeyB', '∫', altGr), mac), cmd('rightPanel'))
  })

  it('a terminal passes the app’s keys on and keeps the program’s', () => {
    const linux = where({ preset: 'ctrl' })
    // The finder from a focused terminal: the page's, not the shell's.
    assert.equal(terminalKey(press('Ctrl+Shift+KeyA', 'A'), linux), 'app')
    assert.equal(terminalKey(press('Ctrl+Shift+KeyC', 'C'), linux), 'copy')
    assert.equal(terminalKey(press('Ctrl+Shift+KeyV', 'V'), linux), 'paste')
    assert.equal(terminalKey(press('Ctrl+KeyR'), linux), null)
    assert.equal(terminalKey(press('Ctrl+Shift+KeyR', 'R'), linux), null)
    assert.equal(terminalKey(press('Alt+KeyF'), linux), null)
    // Under Ctrl+Shift, Ctrl+J is the program's; under Ctrl, the bottom panel's.
    assert.equal(terminalKey(press('Ctrl+KeyJ'), where({ preset: 'ctrlShift' })), null)
    assert.equal(terminalKey(press('Ctrl+KeyJ'), linux), 'app')
    // A ⌘ key never reaches the shell, bound or not.
    assert.equal(terminalKey(press('Meta+KeyQ'), where({ mac: true, preset: 'cmd' })), 'app')
    assert.equal(terminalKey(press('Meta+KeyK'), where({ mac: true, preset: 'cmd' })), 'clear')
  })

  it('an overlay takes the rest', () => {
    const lazygit = { entry: 'lazygit', shortcut: sc('Ctrl+Alt+KeyG') }
    const shown = where({ overlay: 'keys', entries: [{ entry: 'quick', shortcut: QUICK_KEY }, lazygit] })
    assert.equal(resolve(press('Ctrl+KeyT'), shown), null)
    assert.equal(resolve(press('Ctrl+Shift+KeyA', 'A'), shown), null)
    assert.equal(resolve(press('Ctrl+Alt+ArrowLeft'), shown), null)
    assert.deepEqual(resolve(press('Ctrl+Backquote', '`'), shown), cmd('overlays'))
    assert.deepEqual(resolve(press('Ctrl+Alt+KeyG'), shown), { kind: 'entry', entry: 'lazygit' })
    assert.deepEqual(resolve(press('Ctrl+Shift+KeyC', 'C'), shown), cmd('copy'))
    assert.deepEqual(resolve(press('Ctrl+Equal', '='), shown), cmd('bigger'))
    // The key for notes is the program's, but over a file or an item, which may be a tab.
    assert.equal(resolve(press('Ctrl+Alt+KeyM'), shown), null)
    assert.equal(resolve(press('Ctrl+Alt+KeyM'), where({})), null)
    assert.deepEqual(resolve(press('Ctrl+Alt+KeyM'), where({ notes: true })), cmd('fileNotes'))
    assert.deepEqual(resolve(press('Ctrl+Alt+KeyM'), { ...shown, notes: true }), cmd('fileNotes'))
    assert.equal(terminalKey(press('Ctrl+Alt+KeyM'), shown), null)
    const m = write(sc('Ctrl+Alt+KeyM'))
    assert.equal(appKeys(shown).some((k) => write(k) === m), false)
    assert.equal(appKeys({ ...shown, notes: true }).some((k) => write(k) === m), true)
    // Over one without the keys, moving the focus gives it the keys.
    const keyless = { ...shown, overlay: 'keyless' as const }
    assert.deepEqual(resolve(press('Ctrl+Alt+ArrowLeft'), keyless), cmd('focusLeft'))
    assert.equal(resolve(press('Ctrl+KeyT'), keyless), null)
  })

  it('Space is never bound', () => {
    const w = where({ entries: [{ entry: 'x', shortcut: sc('Space') }, { entry: 'quick', shortcut: QUICK_KEY }] })
    assert.equal(resolve(press('Space', ' '), w), null)
    assert.equal(resolve(press('Space', ' ', { repeat: true }), w), null)
    assert.equal(resolve(press('Shift+Space', ' '), w), null)
    assert.equal(record(press('Space', ' '), w), null)
    assert.equal(record(press('Shift+Space', ' '), w), null)
    assert.deepEqual(conflicts(sc('Space'), w), [{ on: 'here', what: { kind: 'never', why: 'space' } }])
    // A lone modifier, or a key without Ctrl, Alt or ⌘, records nothing.
    for (const code of ['ShiftLeft', 'ControlRight', 'AltLeft', 'MetaLeft']) {
      assert.equal(record({ ...press('KeyA'), code, key: code.replace(/Left|Right/, '') }, w), null)
    }
    assert.equal(record(press('KeyA'), w), null)
    assert.equal(record(press('Shift+KeyA', 'A'), w), null)
    assert.deepEqual(record(press('Ctrl+Alt+KeyG'), w), sc('Ctrl+Alt+KeyG'))
    assert.deepEqual(conflicts(sc('Shift+KeyA'), w), [{ on: 'here', what: { kind: 'never', why: 'bare' } }])
  })
})

describe('entries', () => {
  it('core wins and the entry is told', () => {
    const w = where({ mac: true, preset: 'cmd', otherPreset: 'ctrl', entries: [{ entry: 'logs', shortcut: sc('Meta+KeyJ') }] })
    assert.deepEqual(resolve(press('Meta+KeyJ'), w), cmd('bottomPanel'))
    const found = conflicts(sc('Meta+KeyJ'), w, 'logs')
    assert.ok(found.some((f) => f.on === 'here' && f.what.kind === 'core' && f.what.id === 'bottomPanel'))
  })

  it('the quick entry’s key is the overlay key', () => {
    const seeded = where()
    assert.deepEqual(resolve(press('Ctrl+Backquote', '`'), seeded), cmd('overlays'))
    assert.deepEqual(resolve(press('Ctrl+Backquote', 'ё'), seeded), cmd('overlays'))
    // Changed: the new chord is the overlay key, the old one nothing; never an entry hit.
    const moved = where({ entries: [{ entry: 'quick', shortcut: sc('Ctrl+Alt+KeyQ') }] })
    assert.deepEqual(resolve(press('Ctrl+Alt+KeyQ'), moved), cmd('overlays'))
    assert.equal(resolve(press('Ctrl+Backquote', '`'), moved), null)
    assert.equal(keyOf('overlays', moved), 'Ctrl+Alt+Q')
    // Cleared: no overlay key.
    const cleared = where({ entries: [] })
    assert.equal(keyOf('overlays', cleared), null)
    assert.equal(resolve(press('Ctrl+Backquote', '`'), cleared), null)
  })

  it('an entry’s ⌘ is the preset’s main key', () => {
    // Stored → under cmd, ctrl, ctrlShift.
    const table: [string, string | null, string | null, string | null][] = [
      ['Meta+KeyL', 'Meta+KeyL', 'Ctrl+KeyL', 'Ctrl+Shift+KeyL'],
      ['Shift+Meta+KeyL', 'Shift+Meta+KeyL', 'Ctrl+Shift+KeyL', 'Ctrl+Shift+KeyL'],
      ['Alt+Meta+KeyL', 'Alt+Meta+KeyL', 'Ctrl+Alt+KeyL', 'Ctrl+Alt+Shift+KeyL'],
      ['Ctrl+KeyL', 'Ctrl+KeyL', 'Ctrl+KeyL', 'Ctrl+KeyL'],
      ['Ctrl+Alt+KeyL', 'Ctrl+Alt+KeyL', 'Ctrl+Alt+KeyL', 'Ctrl+Alt+KeyL'],
      ['Alt+KeyL', 'Alt+KeyL', 'Alt+KeyL', 'Alt+KeyL'],
      ['Ctrl+Backquote', 'Ctrl+Backquote', 'Ctrl+Backquote', 'Ctrl+Backquote'],
      ['Ctrl+Shift+KeyL', 'Ctrl+Shift+KeyL', 'Ctrl+Shift+KeyL', 'Ctrl+Shift+KeyL'],
    ]
    for (const [stored, ...under] of table) {
      PRESETS.forEach((p, i) => {
        const k = chord(sc(stored), p)
        assert.equal(k && write(k), under[i], `${stored} under ${p}`)
      })
    }
    // And it acts that way: ⌘L recorded on a Mac is Ctrl+L under the Ctrl preset here.
    const w = where({ preset: 'ctrl', entries: [{ entry: 'logs', shortcut: sc('Meta+KeyL') }] })
    assert.deepEqual(resolve(press('Ctrl+KeyL'), w), { kind: 'entry', entry: 'logs' })
    assert.equal(resolve(press('Meta+KeyL'), w), null)
    assert.equal(show(sc('Meta+KeyL'), w), 'Ctrl+L')
    assert.equal(show(sc('Meta+KeyL'), { mac: true, preset: 'cmd' }), '⌘L')
  })

  it('⌘D on a Mac is no key under Ctrl', () => {
    for (const code of ['KeyC', 'KeyD', 'KeyZ']) {
      const s = sc(`Meta+${code}`)
      assert.equal(chord(s, 'ctrl'), null)
      assert.notEqual(chord(s, 'cmd'), null)
      const linux = where({ preset: 'ctrl', entries: [{ entry: 'e', shortcut: s }] })
      assert.equal(resolve(press(`Ctrl+${code}`), linux), null)
      const mac = where({ mac: true, preset: 'cmd', otherPreset: 'ctrl', entries: [{ entry: 'e', shortcut: s }] })
      assert.ok(conflicts(s, mac, 'e').some((f) => f.on === 'other' && f.what.kind === 'never' && f.what.why === 'signal'))
      // Stored as Ctrl itself, it is no key anywhere.
      assert.ok(PRESETS.every((p) => chord(sc(`Ctrl+${code}`), p) === null))
    }
  })

  it('Super is not recorded where it is not the main key', () => {
    for (const preset of ['ctrl', 'ctrlShift'] as const) {
      for (const mac of [true, false]) assert.equal(record(press('Meta+KeyL'), where({ preset, mac })), null)
    }
    assert.deepEqual(record(press('Meta+KeyL'), where({ mac: true, preset: 'cmd' })), sc('Meta+KeyL'))
    assert.deepEqual(record(press('Meta+KeyL', 'д'), where({ mac: true, preset: 'cmd' })), sc('Meta+KeyL'))
  })

  it('a meeting of two entries is told', () => {
    const entries = [
      { entry: 'a', shortcut: sc('Meta+KeyL') },
      { entry: 'b', shortcut: sc('Ctrl+KeyL') },
    ]
    const linux = where({ preset: 'ctrl', otherPreset: 'cmd', entries })
    assert.deepEqual(resolve(press('Ctrl+KeyL'), linux), { kind: 'entry', entry: 'a' })
    assert.ok(conflicts(sc('Ctrl+KeyL'), linux, 'b').some((f) => f.on === 'here' && f.what.kind === 'entry' && f.what.entry === 'a'))
    // On a Mac under ⌘ they do not meet here; they do on the other kind of device.
    const mac = where({ mac: true, preset: 'cmd', otherPreset: 'ctrl', entries })
    const found = conflicts(sc('Ctrl+KeyL'), mac, 'b').filter((f) => f.what.kind === 'entry')
    assert.deepEqual(found, [{ on: 'other', what: { kind: 'entry', entry: 'a' } }])
  })

  it('entries of two projects may share a key', () => {
    const entries = [
      { entry: 'a', shortcut: sc('Ctrl+Alt+KeyL'), scope: { project: 'p1' } },
      { entry: 'b', shortcut: sc('Ctrl+Alt+KeyL'), scope: { project: 'p2' } },
      { entry: 'c', shortcut: sc('Ctrl+Alt+KeyM'), scope: 'all' as const },
    ]
    const w = where({ entries, project: 'p2' })
    assert.equal(conflicts(sc('Ctrl+Alt+KeyL'), w, 'b').filter((f) => f.what.kind === 'entry').length, 0)
    assert.deepEqual(resolve(press('Ctrl+Alt+KeyL'), w), { kind: 'entry', entry: 'b' })
    assert.deepEqual(resolve(press('Ctrl+Alt+KeyL'), { ...w, project: 'p1' }), { kind: 'entry', entry: 'a' })
    // One for all projects meets every project's.
    assert.ok(conflicts(sc('Ctrl+Alt+KeyM'), w, 'b').some((f) => f.what.kind === 'entry' && f.what.entry === 'c'))
    // A new entry for p1 only meets a's.
    const fresh = conflicts(sc('Ctrl+Alt+KeyL'), w, undefined, { project: 'p1' }).filter((f) => f.what.kind === 'entry')
    assert.deepEqual(fresh, [{ on: 'here', what: { kind: 'entry', entry: 'a' } }])
  })

  it('a shortcut tells what programs and browsers lose', () => {
    const linux = where({ preset: 'ctrlShift', otherPreset: 'ctrlShift' })
    assert.deepEqual(conflicts(sc('Ctrl+KeyR'), linux), [{ on: 'here', what: { kind: 'program', does: 'searches the history' } }])
    assert.deepEqual(conflicts(sc('Alt+KeyF'), linux), [{ on: 'here', what: { kind: 'program', does: 'moves by words in a shell and is used by editors' } }])
    assert.ok(conflicts(sc('Ctrl+KeyN'), linux).some((f) => f.what.kind === 'browser'))
    assert.deepEqual(conflicts(sc('Ctrl+Alt+KeyG'), linux), [])
  })
})

describe('words', () => {
  it('shows chords in the device’s words and Electron’s', () => {
    const mac = where({ mac: true, preset: 'cmd' })
    assert.equal(keyOf('splitRight', mac), '⇧⌘D')
    assert.equal(keyOf('splitDown', mac), '⌥⇧⌘D')
    assert.equal(keyOf('splitRight', where({ preset: 'ctrl' })), 'Ctrl+Shift+D')
    assert.equal(keyOf('newTab', where({ preset: 'cmd', desktop: false })), 'Alt+Super+T')
    assert.equal(accelerator('splitRight', mac), 'Shift+Command+D')
    assert.equal(accelerator('settings', where({ preset: 'ctrl' })), 'Ctrl+,')
    assert.equal(accelerator('focusLeft', where({ preset: 'ctrl', desktop: false })), 'Ctrl+Alt+Left')
    assert.equal(accelerator('overlays', where()), 'Ctrl+`')
  })
})

describe('plugins’ keys', () => {
  const note = { plugin: 'dev.x.notes', action: 'new', shortcut: sc('Ctrl+Alt+KeyN') }
  it('a key the person gave a plugin’s command is that command, after core’s keys and the entries', () => {
    const w = where({ plugins: [note] })
    assert.deepEqual(resolve(press('Ctrl+Alt+KeyN'), w), { kind: 'plugin', plugin: 'dev.x.notes', action: 'new' })
    // A core key and an entry's key win it.
    const core = where({ plugins: [{ ...note, shortcut: sc('Ctrl+KeyT') }] })
    assert.deepEqual(resolve(press('Ctrl+KeyT'), core), cmd('newTab'))
    const entry = where({ entries: [{ entry: 'logs', shortcut: sc('Ctrl+Alt+KeyN') }], plugins: [note] })
    assert.deepEqual(resolve(press('Ctrl+Alt+KeyN'), entry), { kind: 'entry', entry: 'logs' })
    // Never the program's, in a terminal: the app has it.
    assert.equal(terminalKey(press('Ctrl+Alt+KeyN'), w), 'app')
  })

  it('over an overlay the program keeps it; with no key given, nothing', () => {
    assert.equal(resolve(press('Ctrl+Alt+KeyN'), where({ plugins: [note], overlay: 'keys' })), null)
    assert.equal(resolve(press('Ctrl+Alt+KeyN'), where({ plugins: [note], overlay: 'keyless' })), null)
    assert.equal(resolve(press('Ctrl+Alt+KeyN'), where()), null)
  })
})

it('a person’s own key for a command is the only one it has, and wins over the preset’s', () => {
  const sc = parse
  const w = where({ mac: true, preset: 'cmd', otherPreset: 'ctrl', keys: { leftPanel: sc('Meta+KeyJ'), moveLeft: sc('Ctrl+Meta+ArrowLeft'), palette: null } })
  assert.deepEqual(resolve(press('Meta+KeyJ'), w), { kind: 'command', id: 'leftPanel' })
  assert.deepEqual(resolve(press('Ctrl+Meta+ArrowLeft'), w), { kind: 'command', id: 'moveLeft' })
  for (const old of ['Meta+KeyB', 'Alt+Shift+Meta+ArrowLeft', 'Shift+Meta+KeyP']) assert.equal(resolve(press(old), w), null, old)
  // The bottom panel's ⌘J is given away: it has none, and has it again with the key given back.
  assert.equal(keyOf('bottomPanel', w), null)
  assert.equal(keyOf('leftPanel', w), '⌘J')
  assert.equal(keyOf('palette', w), null)
  assert.equal(keyOf('bottomPanel', { ...w, keys: {} }), '⌘J')
  assert.equal(accelerator('leftPanel', w), 'Command+J')
  assert.equal(holderOf(sc('Meta+KeyJ'), w), 'leftPanel')
  assert.equal(holderOf(sc('Meta+KeyJ'), w, ['leftPanel']), null)
  // A plugin's page is told the same keys.
  const told = appKeys(w).map(write)
  assert.ok(told.includes('Meta+KeyJ') && !told.includes('Meta+KeyB') && !told.includes('Shift+Meta+KeyP'))
})

it('an own key: the overlays’ stays the quick terminal’s, a browser’s own is none there, and ⌘ is the preset’s main key', () => {
  const quick = where({ keys: { overlays: parse('Ctrl+Alt+KeyQ') } })
  assert.equal(keyOf('overlays', quick), 'Ctrl+`')
  const t = where({ mac: true, preset: 'cmd', keys: { settings: parse('Meta+KeyN') } })
  assert.equal(keyOf('settings', t), '⌘N')
  assert.equal(keyOf('settings', { ...t, desktop: false }), null)
  assert.equal(keyOf('settings', where({ preset: 'ctrlShift', keys: { settings: parse('Meta+KeyG') } })), 'Ctrl+Shift+G')
  // One that would be Ctrl+C under the preset is the program's.
  const c = where({ preset: 'ctrl', keys: { settings: parse('Meta+KeyC') } })
  assert.equal(resolve(press('Ctrl+KeyC'), c), null)
  assert.equal(keyOf('settings', c), null)
})

it('a terminal’s own command goes by the person’s key', () => {
  const w = where({ mac: true, preset: 'cmd', keys: { clear: parse('Ctrl+Meta+KeyK') } })
  assert.equal(terminalKey(press('Ctrl+Meta+KeyK'), w), 'clear')
  // ⌘K is nobody's now, and still never sent to the shell.
  assert.equal(terminalKey(press('Meta+KeyK'), w), 'app')
})
