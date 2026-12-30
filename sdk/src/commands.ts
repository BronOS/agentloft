// The app's commands, each with an id and its keys under every keyboard preset: one table for the web client and the
// desktop app (its menu is built from it). The keys are Settings › Keyboard's; a browser column where a browser keeps
// the app's key for itself. Entries of the New tab menu bring their own shortcuts as data (keymap.ts).

import type { EntryId, Preset, Shortcut } from './protocol.gen.ts'

export type { EntryId, Preset, Shortcut }

export type ProjectCommand = `project${1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9}`
export type TabCommand =
  | 'newTab'
  | 'newTabMenu'
  | 'closeTab'
  | 'nextTab'
  | 'previousTab'
  | 'searchTabs'
  | ProjectCommand
  | 'splitRight'
  | 'splitDown'
  | 'focusLeft'
  | 'focusRight'
  | 'focusUp'
  | 'focusDown'
  | 'moveLeft'
  | 'moveRight'
  | 'moveUp'
  | 'moveDown'
export type PanelCommand = 'leftPanel' | 'bottomPanel' | 'rightPanel'
export type OverlayCommand = 'overlays' | 'fileNotes'
export type AppCommand = 'settings' | 'openProject' | 'palette' | 'pluginButtons'
/** Acted on by the focused terminal itself, never by the window. */
export type TerminalCommand = 'copy' | 'paste' | 'clear' | 'bigger' | 'smaller' | 'normal'
export type CommandId = TabCommand | PanelCommand | OverlayCommand | AppCommand | TerminalCommand

/** Every command the window acts on, each with its handler; `null`: not for this caller (a guest opens no tab). */
export type CommandHandlers = Record<Exclude<CommandId, TerminalCommand>, (() => void) | null>

/**
 * A chord: modifiers then the key's `code`, joined by `+` ("Shift+Meta+KeyD"). `null`: no key, the button only.
 */
export type Chord = string | null

export interface Command {
  area: 'Tabs' | 'Splits' | 'Panels and overlays' | 'App' | 'In a terminal'
  label: string
  note?: string
  keys: Record<Preset, Chord>
  /** In a browser, where it differs: the browser keeps the app's key (⌘T, Ctrl+Tab). */
  browser?: Partial<Record<Preset, Chord>>
  /** As `browser`, on a Mac only. */
  browserMac?: Partial<Record<Preset, Chord>>
}

const all = (k: Chord): Record<Preset, Chord> => ({ cmd: k, ctrl: k, ctrlShift: k })
const three = (cmd: Chord, ctrl: Chord, ctrlShift: Chord): Record<Preset, Chord> => ({ cmd, ctrl, ctrlShift })

const project = (n: number): Command => ({
  area: 'Tabs',
  label: `Go to project ${n}`,
  keys: three(`Meta+Digit${n}`, `Ctrl+Digit${n}`, `Ctrl+Shift+Digit${n}`),
})

const focus = (label: string, arrow: string): Command => ({
  area: 'Splits',
  label: `Focus the pane ${label}`,
  keys: three(`Alt+Meta+${arrow}`, `Ctrl+Alt+${arrow}`, `Ctrl+Alt+${arrow}`),
  // A Mac's browsers keep ⌥⌘← and ⌥⌘→ for their own tabs.
  browserMac: { cmd: `Ctrl+Alt+Meta+${arrow}` },
})

/** The keys that focus the pane there, with Shift. */
const move = (label: string, arrow: string): Command => ({
  area: 'Splits',
  label: `Move the pane ${label} in its split`,
  keys: three(`Alt+Shift+Meta+${arrow}`, `Ctrl+Alt+Shift+${arrow}`, `Ctrl+Alt+Shift+${arrow}`),
  browserMac: { cmd: `Ctrl+Alt+Shift+Meta+${arrow}` },
})

export const COMMANDS: Record<CommandId, Command> = {
  newTab: {
    area: 'Tabs',
    label: 'New tab',
    note: 'The default entry',
    keys: three('Meta+KeyT', 'Ctrl+KeyT', 'Ctrl+Shift+KeyT'),
    browser: { cmd: 'Alt+Meta+KeyT', ctrl: 'Ctrl+Alt+KeyT', ctrlShift: 'Ctrl+Alt+Shift+KeyT' },
  },
  newTabMenu: {
    area: 'Tabs',
    label: 'Open the New tab menu',
    keys: three('Shift+Meta+KeyT', 'Ctrl+Shift+KeyT', 'Ctrl+Alt+Shift+KeyT'),
    browser: { cmd: 'Alt+Shift+Meta+KeyT', ctrl: 'Ctrl+Alt+Shift+KeyT', ctrlShift: null },
  },
  closeTab: {
    area: 'Tabs',
    label: 'Close tab',
    keys: three('Meta+KeyW', 'Ctrl+KeyW', 'Ctrl+Shift+KeyW'),
    browser: { cmd: 'Alt+Meta+KeyW', ctrl: 'Ctrl+Alt+KeyW', ctrlShift: 'Ctrl+Alt+Shift+KeyW' },
  },
  nextTab: {
    area: 'Tabs',
    label: 'Switch tab',
    note: 'Every tab, members of groups and splits too, most recent first',
    keys: all('Ctrl+Tab'),
    browser: all('Ctrl+Shift+BracketRight'),
  },
  previousTab: {
    area: 'Tabs',
    label: 'Previous tab',
    keys: all('Ctrl+Shift+Tab'),
    browser: all('Ctrl+Shift+BracketLeft'),
  },
  searchTabs: { area: 'Tabs', label: 'Search all tabs', keys: three('Shift+Meta+KeyA', 'Ctrl+Shift+KeyA', 'Ctrl+Shift+KeyA') },
  project1: project(1),
  project2: project(2),
  project3: project(3),
  project4: project(4),
  project5: project(5),
  project6: project(6),
  project7: project(7),
  project8: project(8),
  project9: project(9),
  splitRight: {
    area: 'Splits',
    label: 'Split right',
    note: 'A new tab beside the focused pane',
    keys: three('Shift+Meta+KeyD', 'Ctrl+Shift+KeyD', 'Ctrl+Shift+KeyD'),
  },
  splitDown: { area: 'Splits', label: 'Split down', keys: three('Alt+Shift+Meta+KeyD', 'Ctrl+Alt+Shift+KeyD', 'Ctrl+Alt+Shift+KeyD') },
  focusLeft: focus('left', 'ArrowLeft'),
  focusRight: focus('right', 'ArrowRight'),
  focusUp: focus('above', 'ArrowUp'),
  focusDown: focus('below', 'ArrowDown'),
  moveLeft: move('left', 'ArrowLeft'),
  moveRight: move('right', 'ArrowRight'),
  moveUp: move('up', 'ArrowUp'),
  moveDown: move('down', 'ArrowDown'),
  // The left panel: ⌘B, as editors' left sidebar; under the Ctrl schemes Ctrl+Shift+B, since a plain Ctrl+B is the
  // program's (tmux's prefix) and Ctrl+Alt+L locks the screen on many Linux desktops.
  leftPanel: {
    area: 'Panels and overlays',
    label: 'Left panel',
    keys: three('Meta+KeyB', 'Ctrl+Shift+KeyB', 'Ctrl+Shift+KeyB'),
  },
  bottomPanel: {
    area: 'Panels and overlays',
    label: 'Bottom panel',
    keys: three('Meta+KeyJ', 'Ctrl+KeyJ', 'Ctrl+Shift+KeyJ'),
  },
  rightPanel: {
    area: 'Panels and overlays',
    label: 'Right panel',
    keys: three('Alt+Meta+KeyB', 'Ctrl+Alt+KeyB', 'Ctrl+Alt+Shift+KeyB'),
  },
  overlays: {
    area: 'Panels and overlays',
    label: 'Hide or show the overlays',
    note: 'The quick terminal’s key. A click outside hides them too; Esc stays with the program.',
    // Its key is the quick terminal entry's (keymap.ts), whatever the person set there.
    keys: all(null),
  },
  // Only over what takes notes: everywhere else its keys are the program's (keymap.ts).
  fileNotes: {
    area: 'Panels and overlays',
    label: 'Note on a file in an overlay, or on an item such as a mail',
    note: 'On the text you selected, or else on the whole of it',
    keys: three('Alt+Meta+KeyM', 'Ctrl+Alt+KeyM', 'Ctrl+Alt+KeyM'),
  },
  settings: { area: 'App', label: 'Settings', keys: three('Meta+Comma', 'Ctrl+Comma', 'Ctrl+Shift+Comma') },
  openProject: { area: 'App', label: 'Open a project', keys: three('Meta+KeyO', 'Ctrl+KeyO', 'Ctrl+Shift+KeyO') },
  // The command palette: ⇧⌘P, as editors have it. A browser keeps ⇧⌘P and Ctrl+Shift+P for a private window, so there
  // it is ⌥⇧⌘P (Ctrl+Alt+Shift+P).
  palette: {
    area: 'App',
    label: 'Command palette',
    keys: three('Shift+Meta+KeyP', 'Ctrl+Shift+KeyP', 'Ctrl+Alt+Shift+KeyP'),
    browser: { cmd: 'Alt+Shift+Meta+KeyP', ctrl: 'Ctrl+Alt+Shift+KeyP' },
  },
  // The buttons plugins put on the focused terminal's corner, as a menu: the keyboard reaches what the pointer finds.
  pluginButtons: {
    area: 'In a terminal',
    label: 'Plugin buttons on this terminal',
    keys: three('Meta+Period', 'Ctrl+Period', 'Ctrl+Shift+Period'),
  },
  copy: { area: 'In a terminal', label: 'Copy', keys: three('Meta+KeyC', 'Ctrl+Shift+KeyC', 'Ctrl+Shift+KeyC') },
  paste: { area: 'In a terminal', label: 'Paste', keys: three('Meta+KeyV', 'Ctrl+Shift+KeyV', 'Ctrl+Shift+KeyV') },
  clear: { area: 'In a terminal', label: 'Clear the screen', keys: three('Meta+KeyK', 'Ctrl+Shift+KeyK', 'Ctrl+Shift+KeyK') },
  bigger: { area: 'In a terminal', label: 'Text bigger', keys: three('Meta+Equal', 'Ctrl+Equal', 'Ctrl+Shift+Equal') },
  smaller: { area: 'In a terminal', label: 'Text smaller', keys: three('Meta+Minus', 'Ctrl+Minus', 'Ctrl+Shift+Minus') },
  normal: { area: 'In a terminal', label: 'Text back to normal', keys: three('Meta+Digit0', 'Ctrl+Digit0', 'Ctrl+Shift+Digit0') },
}

export const COMMAND_IDS = Object.keys(COMMANDS) as CommandId[]

const TERMINAL: ReadonlySet<CommandId> = new Set<TerminalCommand>(['copy', 'paste', 'clear', 'bigger', 'smaller', 'normal'])

export function isTerminalCommand(id: CommandId): id is TerminalCommand {
  return TERMINAL.has(id)
}

/** The fixed id of the quick terminal's entry: its shortcut is the overlay key. */
export const QUICK: EntryId = 'quick'
