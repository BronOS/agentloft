// Which command a key press is, and what a recorded shortcut would clash with. Pure: the window listener
// (client/src/keys.ts) and the terminal's own key handler both ask here, with the same `Where`.
//
// Which key it is: a core letter goes by the letter typed, and by its place when that is not a Latin one, so Dvorak
// keeps its letters and a Russian layout gives the US ones. Every other core key, and every entry shortcut, goes by its
// place (`code`). An entry's ⌘ is the preset's main key: ⌘ under `cmd`, Ctrl under `ctrl`, Ctrl+Shift under `ctrlShift`.

import type { MenuScope } from './protocol.gen.ts'
import {
  COMMAND_IDS,
  COMMANDS,
  QUICK,
  isTerminalCommand,
  type Chord,
  type CommandId,
  type EntryId,
  type Preset,
  type Shortcut,
  type TerminalCommand,
} from './commands.ts'

/** Everything the answer depends on besides the key. */
export interface Where {
  /** This device is a Mac (⌘ symbols; a Mac's browsers keep other keys). */
  mac: boolean
  /** In the desktop app, which gets the keys a browser keeps. */
  desktop: boolean
  /** This kind of device's preset. */
  preset: Preset
  /** The other kind of device's preset: a shortcut is checked under both. */
  otherPreset: Preset
  /** The New tab menu's entries with a shortcut, in menu order: the first one wins a chord. */
  entries: readonly { entry: EntryId; shortcut: Shortcut; scope?: MenuScope }[]
  /** The overlays: none shown, the top one shown without the keys, or with them. */
  overlay: 'none' | 'keyless' | 'keys'
  /** What is in front takes the person's notes: a file in an overlay, or a plugin's item, also in a tab. Its key is there. */
  notes?: boolean
  /** The project this window shows; an entry of another project has no key here. */
  project?: string | null
  /** The person's own keys for commands, over the preset's; null: none (Settings › Keyboard). */
  keys?: Partial<Record<CommandId, Shortcut | null>>
  /** The keys the person gave plugins' palette actions (Settings › Keyboard). A plugin brings no key of its own. */
  plugins?: readonly { plugin: string; action: string; shortcut: Shortcut }[]
}

export type Hit = { kind: 'command'; id: CommandId } | { kind: 'entry'; entry: EntryId } | { kind: 'plugin'; plugin: string; action: string }

type Key = Pick<KeyboardEvent, 'code' | 'key' | 'ctrlKey' | 'altKey' | 'shiftKey' | 'metaKey' | 'repeat'> & {
  getModifierState?: KeyboardEvent['getModifierState']
}

const MODIFIER_CODES = /^(?:Control|Shift|Alt|Meta|OS)(?:Left|Right)?$|^(?:AltGraph|CapsLock|Fn|FnLock)$/

/** A chord written as in commands.ts ("Ctrl+Shift+KeyD"), as a shortcut. */
export function parse(chord: string): Shortcut {
  const parts = chord.split('+')
  const code = parts.pop() ?? ''
  return {
    code,
    ctrl: parts.includes('Ctrl'),
    alt: parts.includes('Alt'),
    shift: parts.includes('Shift'),
    meta: parts.includes('Meta'),
  }
}

/** A shortcut written as a chord, modifiers in a fixed order. */
export function write(s: Shortcut): string {
  return [s.ctrl && 'Ctrl', s.alt && 'Alt', s.shift && 'Shift', s.meta && 'Meta', s.code].filter(Boolean).join('+')
}

const sameMods = (a: Shortcut, b: Shortcut) => a.ctrl === b.ctrl && a.alt === b.alt && a.shift === b.shift && a.meta === b.meta
const same = (a: Shortcut, b: Shortcut) => a.code === b.code && sameMods(a, b)

function fromEvent(e: Key): Shortcut {
  return { code: e.code, ctrl: e.ctrlKey, alt: e.altKey, shift: e.shiftKey, meta: e.metaKey }
}

/**
 * The Latin letter a key typed ("T"); for a key that typed another script's letter (or with a Mac's Option, another
 * character), the letter at its place; null when it typed a Latin non-letter (Dvorak's comma sits on the W place).
 */
function letterOf(e: Key): string | null {
  if (/^[a-z]$/i.test(e.key)) return e.key.toUpperCase()
  if (/^[\x20-\x7e]$/.test(e.key)) return null
  const m = /^Key([A-Z])$/.exec(e.code)
  return m ? m[1]! : null
}

/** Does a core chord match the event: a letter by the letter typed, the rest by place. */
function coreMatches(chord: Shortcut, e: Key, ev: Shortcut): boolean {
  if (!sameMods(chord, ev)) return false
  const letter = /^Key([A-Z])$/.exec(chord.code)
  return letter ? letterOf(e) === letter[1] : chord.code === e.code
}

/** The keys the preset gives a core command here: the browser's where a browser keeps the app's own. */
function presetKeys(id: CommandId, preset: Preset, mac: boolean, desktop: boolean): Shortcut[] {
  const c = COMMANDS[id]
  const app = c.keys[preset]
  const browser = (mac ? c.browserMac?.[preset] : undefined) ?? c.browser?.[preset]
  const own = desktop || browser === undefined ? app : browser
  const chords: Chord[] = [own]
  // Both pairs for switching tabs work in the app and in a browser, so one habit serves both; the first is the one shown.
  // A browser that keeps Ctrl+Tab for its own tabs never lets the page see it.
  if ((id === 'nextTab' || id === 'previousTab') && browser !== undefined) chords.push(own === app ? browser : app)
  return chords.filter((x): x is string => x !== null).map(parse)
}

/** The key the person gave a command, as it acts here; null: none (removed, a program's, or one this browser keeps).
 * Undefined: they gave it none. */
function ownKey(id: CommandId, w: Keyed): Shortcut | null | undefined {
  // The overlays' key is the quick terminal entry's.
  const s = id === 'overlays' ? undefined : w.keys?.[id]
  if (!s) return s
  const k = chord(s, w.preset)
  return k && !w.desktop && browserKeeps(k, w.mac) ? null : k
}

type Keyed = Pick<Where, 'preset' | 'mac' | 'desktop' | 'keys'>

/** The keys a core command answers to here: the person's own, else the preset's, less any they gave another command. */
function coreKeys(id: CommandId, w: Keyed): Shortcut[] {
  const mine = ownKey(id, w)
  if (mine !== undefined) return mine ? [mine] : []
  const given = Object.keys(w.keys ?? {}).flatMap((x) => ownKey(x as CommandId, w) ?? [])
  return presetKeys(id, w.preset, w.mac, w.desktop).filter((k) => !given.some((g) => same(g, k)))
}

/** The preset's key of a command in the app, whatever the person gave it. */
export const presetKey = (id: CommandId, w: Pick<Where, 'preset' | 'mac'>): Shortcut | null => presetKeys(id, w.preset, w.mac, true)[0] ?? null

/** The command that has this key here, in the app or in a browser, not counting `but`. */
export function holderOf(s: Shortcut, w: Where, but: readonly CommandId[] = []): CommandId | null {
  const k = chord(s, w.preset)
  if (!k) return null
  return COMMAND_IDS.find((id) => !but.includes(id) && [true, false].some((desktop) => coreKeys(id, { ...w, desktop }).some((c) => same(c, k)))) ?? null
}

/** Every chord the app takes in a window like this one: its commands' (a terminal's own excepted) and the New tab
 * menu's entries'. A plugin page forwards these to the app instead of using them; the key for notes only one that takes
 * them (`w.notes`). */
export function appKeys(w: Where): Shortcut[] {
  const out = COMMAND_IDS.filter((id) => !isTerminalCommand(id) && (id !== 'fileNotes' || w.notes)).flatMap((id) => coreKeys(id, w))
  for (const e of w.entries) {
    const c = chord(e.shortcut, w.preset)
    if (c) out.push(c)
  }
  return out
}

/** The same keys pressed: one code, the same modifiers. */
export function sameKeys(a: Shortcut, b: Shortcut): boolean {
  return a.code === b.code && a.ctrl === b.ctrl && a.alt === b.alt && a.shift === b.shift && a.meta === b.meta
}

/**
 * The keys an entry's shortcut is under a preset: its ⌘ becomes the preset's main key; Ctrl, Alt and Shift stay.
 * `null`: it would be Ctrl+C, D or Z, which always reach the program.
 */
export function chord(s: Shortcut, p: Preset): Shortcut | null {
  const out = mapped(s, p)
  return signal(out) ? null : out
}

/** The keys a stored shortcut means under a preset, even when that is Ctrl+C, D or Z (to say so). */
function mapped(s: Shortcut, p: Preset): Shortcut {
  if (s.meta && p === 'ctrl') return { ...s, meta: false, ctrl: true }
  if (s.meta && p === 'ctrlShift') return { ...s, meta: false, ctrl: true, shift: true }
  return s
}

/** Ctrl+C, Ctrl+D and Ctrl+Z: interrupt, end of input, pause. No preset and no entry ever takes them. */
function signal(s: Shortcut): boolean {
  return s.ctrl && !s.alt && !s.shift && !s.meta && (s.code === 'KeyC' || s.code === 'KeyD' || s.code === 'KeyZ')
}

function visible(scope: MenuScope | undefined, project: string | null | undefined): boolean {
  return scope === undefined || scope === 'all' || project == null || scope.project === project
}

function meets(a: MenuScope | undefined, b: MenuScope | undefined): boolean {
  return a === undefined || b === undefined || a === 'all' || b === 'all' || a.project === b.project
}

const FOCUS: ReadonlySet<CommandId> = new Set<CommandId>(['focusLeft', 'focusRight', 'focusUp', 'focusDown'])

/** What a key press is, or `null`: it is the program's (or nobody's). */
export function resolve(e: Key, w: Where): Hit | null {
  // AltGr types characters on Linux; a Mac's Option is Alt, which the app's keys use.
  if (!w.mac && e.getModifierState?.('AltGraph')) return null
  if (MODIFIER_CODES.test(e.code) || e.code === '') return null
  const ev = fromEvent(e)
  // Space alone, pressed or held, is dictation's.
  if (e.code === 'Space' && !ev.ctrl && !ev.alt && !ev.meta) return null
  // The person's own keys first, and by place, as an entry's.
  const core =
    COMMAND_IDS.find((id) => {
      const k = ownKey(id, w)
      return k ? same(k, ev) : false
    }) ?? COMMAND_IDS.find((id) => ownKey(id, w) === undefined && coreKeys(id, w).some((k) => coreMatches(k, e, ev)))
  if (core === 'fileNotes') return w.notes ? { kind: 'command', id: core } : null
  if (core !== undefined) {
    // Over an overlay, only what acts on it or in a terminal; every other key goes to the program.
    if (w.overlay === 'none' || isTerminalCommand(core) || (w.overlay === 'keyless' && FOCUS.has(core))) {
      return { kind: 'command', id: core }
    }
    return null
  }
  for (const x of w.entries) {
    if (!visible(x.scope, w.project)) continue
    const k = chord(x.shortcut, w.preset)
    if (k && same(k, ev)) return x.entry === QUICK ? { kind: 'command', id: 'overlays' } : { kind: 'entry', entry: x.entry }
  }
  // A plugin's key, last: core's keys and the menu's entries win it. Over an overlay the program keeps it.
  if (w.overlay !== 'none') return null
  for (const x of w.plugins ?? []) {
    const k = chord(x.shortcut, w.preset)
    if (k && same(k, ev)) return { kind: 'plugin', plugin: x.plugin, action: x.action }
  }
  return null
}

/**
 * For a terminal's own key handler: a terminal command it acts on itself, `'app'` for a key that is not the program's
 * (the window has it, or it is a ⌘/Super key: never sent to the shell), `null` for the program's.
 */
export function terminalKey(e: Key, w: Where): TerminalCommand | 'app' | null {
  const hit = resolve(e, w)
  if (hit?.kind === 'command' && isTerminalCommand(hit.id)) return hit.id
  if (hit !== null || e.metaKey) return 'app'
  return null
}

/** The shortcut a key press records, or `null`: a lone modifier, a key without Ctrl, Alt or ⌘, or ⌘/Super where the
 * preset's main key is not ⌘ (it would be stored as ⌘, which there means Ctrl). */
export function record(e: Key, w: Where): Shortcut | null {
  const s = raw(e)
  if (!s || (!s.ctrl && !s.alt && !s.meta)) return null
  if (s.meta && w.preset !== 'cmd') return null
  return s
}

/** The key press as a shortcut, whatever it is; `null` for a lone modifier. For a dialog that says why it refuses. */
export function raw(e: Key): Shortcut | null {
  if (MODIFIER_CODES.test(e.code) || e.code === '') return null
  return fromEvent(e)
}

const KEY_NAMES: Record<string, string> = {
  Backquote: '`',
  Minus: '-',
  Equal: '=',
  BracketLeft: '[',
  BracketRight: ']',
  Backslash: '\\',
  Semicolon: ';',
  Quote: "'",
  Comma: ',',
  Period: '.',
  Slash: '/',
  ArrowLeft: '←',
  ArrowRight: '→',
  ArrowUp: '↑',
  ArrowDown: '↓',
  Escape: 'Esc',
}

function keyName(code: string): string {
  const m = /^(?:Key([A-Z])|Digit(\d)|Numpad(\d))$/.exec(code)
  if (m) return m[1] ?? m[2] ?? m[3]!
  return KEY_NAMES[code] ?? code
}

/** A chord in the device's words: "⇧⌘D" on a Mac, "Ctrl+Shift+D" elsewhere. A stored shortcut shows as it acts here. */
export function show(s: Shortcut | string, w: Pick<Where, 'mac' | 'preset'>): string {
  const k = typeof s === 'string' ? parse(s) : mapped(s, w.preset)
  const key = keyName(k.code)
  if (w.mac) return `${k.ctrl ? '⌃' : ''}${k.alt ? '⌥' : ''}${k.shift ? '⇧' : ''}${k.meta ? '⌘' : ''}${key}`
  return [k.ctrl && 'Ctrl', k.alt && 'Alt', k.shift && 'Shift', k.meta && 'Super', key].filter(Boolean).join('+')
}

/** The shortcut that runs a command here, as it acts now (the overlay key is the quick terminal entry's). */
function activeKey(id: CommandId, w: Where): Shortcut | null {
  if (id === 'overlays') {
    const quick = w.entries.find((x) => x.entry === QUICK)
    return quick ? chord(quick.shortcut, w.preset) : null
  }
  return coreKeys(id, w)[0] ?? null
}

/** A command's key in the device's words, for menus and buttons; `null`: it has none here. */
export function keyOf(id: CommandId, w: Where): string | null {
  const k = activeKey(id, w)
  return k ? show(k, { mac: w.mac, preset: 'cmd' }) : null
}

const ACCEL_KEYS: Record<string, string> = {
  Backquote: '`',
  Minus: '-',
  Equal: '=',
  BracketLeft: '[',
  BracketRight: ']',
  Comma: ',',
  Period: '.',
  Slash: '/',
  ArrowLeft: 'Left',
  ArrowRight: 'Right',
  ArrowUp: 'Up',
  ArrowDown: 'Down',
  Tab: 'Tab',
}

/** A command's key in Electron's accelerator words ("Shift+Command+D"), for the desktop app's menu. */
export function accelerator(id: CommandId, w: Where): string | null {
  const k = activeKey(id, { ...w, desktop: true })
  if (!k) return null
  const m = /^(?:Key([A-Z])|Digit(\d))$/.exec(k.code)
  const key = m ? (m[1] ?? m[2]!) : /^F\d{1,2}$/.test(k.code) ? k.code : ACCEL_KEYS[k.code]
  if (key === undefined) return null
  return [k.ctrl && 'Ctrl', k.alt && 'Alt', k.shift && 'Shift', k.meta && (w.mac ? 'Command' : 'Super'), key]
    .filter(Boolean)
    .join('+')
}

/** What a plain Ctrl key does in a shell, for "Programs will no longer get Ctrl+W". */
export const CTRL_USE: Readonly<Record<string, string>> = {
  KeyA: 'goes to the start of the line',
  KeyB: 'moves back a character (and is tmux’s prefix)',
  KeyE: 'goes to the end of the line',
  KeyF: 'moves forward a character',
  KeyK: 'deletes to the end of the line',
  KeyL: 'clears the screen',
  KeyN: 'goes to the next command',
  KeyP: 'goes to the previous command',
  KeyR: 'searches the history',
  KeyT: 'swaps two characters',
  KeyU: 'deletes the line',
  KeyW: 'deletes a word',
  KeyY: 'pastes what was deleted',
  KeyO: 'runs a command and fetches the next',
  KeyJ: 'is a new line',
  Backquote: 'sets a mark in Emacs',
}

export type Conflict =
  | { kind: 'core'; id: CommandId }
  | { kind: 'entry'; entry: EntryId }
  | { kind: 'program'; does: string }
  | { kind: 'browser' }
  | { kind: 'never'; why: 'bare' | 'space' | 'signal' }

/** A conflict under this kind of device's preset (`here`) or the other kind's (`other`). */
export interface Found {
  on: 'here' | 'other'
  what: Conflict
}

/** Plain Ctrl keys each preset takes from programs (Ctrl+Tab and the overlay key's Ctrl+` aside). */
export const TAKEN: Record<Preset, string[]> = {
  cmd: [],
  ctrl: [
    'Ctrl+KeyT',
    'Ctrl+KeyW',
    'Ctrl+KeyJ',
    'Ctrl+KeyO',
    ...[1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => `Ctrl+Digit${n}`),
    'Ctrl+Comma',
    'Ctrl+Period',
    'Ctrl+Equal',
    'Ctrl+Minus',
    'Ctrl+Digit0',
  ],
  ctrlShift: [],
}

/** Keys a browser keeps for its own tabs and windows: there an entry with one has no key. */
function browserKeeps(s: Shortcut, mac: boolean): boolean {
  if (s.code === 'Tab') return s.ctrl
  // A Mac's browsers go from tab to tab with ⌥⌘← and ⌥⌘→.
  if (mac && (s.code === 'ArrowLeft' || s.code === 'ArrowRight')) return s.meta && s.alt && !s.ctrl
  if (s.code !== 'KeyT' && s.code !== 'KeyW' && s.code !== 'KeyN') return false
  const main = mac ? s.meta && !s.ctrl : s.ctrl && !s.meta
  return main && !s.alt
}

/**
 * What a shortcut for an entry would clash with, under both presets in use. `self`: the entry being edited (it never
 * clashes with itself); `scope`: where it is offered (two entries clash only when one project sees both).
 */
export function conflicts(s: Shortcut, w: Where, self?: EntryId, scope?: MenuScope): Found[] {
  if (!s.ctrl && !s.alt && !s.meta) return [{ on: 'here', what: { kind: 'never', why: s.code === 'Space' ? 'space' : 'bare' } }]
  const myScope = scope ?? w.entries.find((x) => x.entry === self)?.scope
  const out: Found[] = []
  const under: [Found['on'], Preset, boolean][] = [['here', w.preset, w.mac]]
  if (w.otherPreset !== w.preset) under.push(['other', w.otherPreset, !w.mac])
  for (const [on, preset, mac] of under) {
    const k = chord(s, preset)
    if (!k) {
      out.push({ on, what: { kind: 'never', why: 'signal' } })
      continue
    }
    const core = COMMAND_IDS.find((id) =>
      [true, false].some((desktop) => coreKeys(id, { preset, mac, desktop, ...(on === 'here' && w.keys ? { keys: w.keys } : {}) }).some((c) => same(c, k))),
    )
    if (core !== undefined) out.push({ on, what: { kind: 'core', id: core } })
    for (const x of w.entries) {
      if (x.entry === self || !meets(x.scope, myScope)) continue
      const theirs = chord(x.shortcut, preset)
      if (theirs && same(theirs, k)) out.push({ on, what: { kind: 'entry', entry: x.entry } })
    }
    if (k.ctrl && !k.alt && !k.shift && !k.meta) {
      out.push({ on, what: { kind: 'program', does: CTRL_USE[k.code] ?? 'is free today, but some programs use it' } })
    } else if (k.alt && !k.ctrl && !k.shift && !k.meta) {
      out.push({ on, what: { kind: 'program', does: 'moves by words in a shell and is used by editors' } })
    }
    if (browserKeeps(k, mac)) out.push({ on, what: { kind: 'browser' } })
  }
  // Said once when both presets give the same answer.
  const key = (f: Found) => JSON.stringify(f.what)
  const here = new Set(out.filter((f) => f.on === 'here').map(key))
  return out.filter((f) => f.on === 'here' || !here.has(key(f)))
}
