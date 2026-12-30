// The window's app keys: one capture-phase listener, ahead of every terminal and field, asking the shared resolver
// (`@agentloft/sdk/keymap.ts`) with this window's `Where`. The App keeps `Where` up to date from the settings; the
// terminal's own key handler reads the same one, so the two never disagree about a key.

import { appWindow } from '@agentloft/sdk/bridge.ts'
import { isTerminalCommand, type CommandHandlers, type CommandId, type EntryId, type Shortcut, type TerminalCommand } from '@agentloft/sdk/commands.ts'
import { resolve, type Hit, type Where } from '@agentloft/sdk/keymap.ts'
import type { MenuEntry } from '@agentloft/sdk/protocol.gen.ts'
import { itemWithKeys } from './files/keys.ts'

function onMac(): boolean {
  if (appWindow) return appWindow.platform === 'mac'
  if (typeof navigator === 'undefined') return false
  const data = (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData
  return /mac|iphone|ipad/i.test(data?.platform || navigator.platform)
}

const mac = onMac()

/** How the Light or dark setting names this computer's own: the system it follows, by platform. */
export function systemLook(): string {
  if (mac) return 'System follows macOS, including its schedule.'
  const p = typeof navigator === 'undefined' ? '' : ((navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform || navigator.platform)
  if (!appWindow && /win/i.test(p)) return 'System follows Windows.'
  return 'System follows the desktop’s light or dark setting.'
}

let current: Where = {
  mac,
  desktop: appWindow !== null,
  // The defaults until the settings arrive: ⌘ on a Mac, Ctrl elsewhere.
  preset: mac ? 'cmd' : 'ctrl',
  otherPreset: mac ? 'ctrl' : 'cmd',
  entries: [],
  overlay: 'none',
}

export function where(): Where {
  return current
}

/** The New tab menu's entries that have a key, as `Where` wants them. */
export function entryKeys(menu: readonly MenuEntry[]): Where['entries'] {
  return menu.flatMap((e) => (e.shortcut ? [{ entry: e.id, shortcut: e.shortcut, scope: e.scope }] : []))
}

export function setWhere(w: Partial<Where>): void {
  current = { ...current, ...w }
}

/** As it is at a press: the keys go from pane to pane without a word to this table. */
const now = (): Where => (current.overlay === 'none' ? { ...current, notes: itemWithKeys() !== null } : current)

/** A dialog of the app's own is open: its fields have the keys, and no command acts (the overlays are not one). */
function ownDialogOpen(): boolean {
  return typeof document !== 'undefined' && document.querySelector('dialog[open]:not([data-overlay])') !== null
}

type Press = Pick<KeyboardEvent, 'isTrusted' | 'isComposing' | 'repeat' | 'preventDefault' | 'stopPropagation'>

/**
 * What one key press does: `null` when it is not the app's here (it goes on to the terminal or the field). A key of the
 * app is stopped before anything below sees it, held down or not; it acts once, on the first press.
 */
export function handle(
  e: Press,
  hit: Hit | null,
  handlers: () => CommandHandlers,
  entry: (id: EntryId) => void,
  plugin: (p: Extract<Hit, { kind: 'plugin' }>) => void = () => {},
): Hit | null {
  // Only a person's key: a paste or a program's output carrying a chord's bytes is no key press at all, and a script's
  // synthetic event is not trusted. Nor a key that confirms an IME's composition.
  if (!e.isTrusted || e.isComposing || hit === null || ownDialogOpen()) return null
  let run: (() => void) | null
  if (hit.kind === 'entry') {
    run = () => entry(hit.entry)
  } else if (hit.kind === 'plugin') {
    run = () => plugin(hit)
  } else {
    // The focused terminal acts on its own keys (copy, paste, clear, text size).
    if (isTerminalCommand(hit.id)) return null
    run = handlers()[hit.id]
    if (run === null) return null
  }
  e.preventDefault()
  e.stopPropagation()
  if (!e.repeat) run()
  return hit
}

/** One capture listener on the window for the app's keys, and in the desktop app its menu's commands, which run the
 * same handlers (the menu shows a key but never takes it, so each reaches the page once); returns their removal. */
export function listen(handlers: () => CommandHandlers, entry: (id: EntryId) => void, plugin?: PluginKeyRun): () => void {
  active = handlers
  activeEntry = entry
  const onKey = (e: KeyboardEvent) => {
    if (Date.now() < typingHeldUntil && !MODIFIERS.has(e.key)) {
      // Right after a page's forwarded chord: what the person goes on typing was meant for the page.
      e.preventDefault()
      e.stopImmediatePropagation()
      return
    }
    handle(e, resolve(e, now()), handlers, entry, plugin)
  }
  addEventListener('keydown', onKey, { capture: true })
  const offMenu = appWindow?.onCommand((id) => {
    if (!isTerminalCommand(id) && !ownDialogOpen()) handlers()[id]?.()
  })
  return () => {
    if (active === handlers) {
      active = null
      activeEntry = null
    }
    removeEventListener('keydown', onKey, { capture: true })
    offMenu?.()
  }
}

/** How long after a page's forwarded chord the keys typed into the window are dropped. A page that asked for "yes"
 * could send a focus move on the "y": the "es⏎" the person goes on typing would land in the pane it moved to. */
export const FORWARD_HOLD_MS = 1000
const MODIFIERS: ReadonlySet<string> = new Set(['Shift', 'Control', 'Alt', 'Meta', 'AltGraph', 'CapsLock', 'Fn'])
let typingHeldUntil = 0

/** The handlers of the window listening now. */
let active: (() => CommandHandlers) | null = null
let activeEntry: ((id: EntryId) => void) | null = null

/** Runs a plugin's action by the key the person gave it. */
export type PluginKeyRun = (p: Extract<Hit, { kind: 'plugin' }>) => void

/** The commands a page's forwarded chord may run: those that move around or move a pane along its split, or open core's own dialog or menu, where the
 * person acts again. Never one that starts or ends a program (a new tab, a split, closing a tab), a New tab menu
 * entry or a plugin's action: a page could send those itself, so they work only with the keys pressed outside a page. */
const FORWARDED: ReadonlySet<CommandId> = new Set<CommandId>([
  'newTabMenu',
  'nextTab',
  'previousTab',
  'searchTabs',
  'project1',
  'project2',
  'project3',
  'project4',
  'project5',
  'project6',
  'project7',
  'project8',
  'project9',
  'focusLeft',
  'focusRight',
  'focusUp',
  'focusDown',
  'moveLeft',
  'moveRight',
  'moveUp',
  'moveDown',
  'leftPanel',
  'bottomPanel',
  'rightPanel',
  'overlays',
  'fileNotes',
  'settings',
  'openProject',
  'palette',
  'pluginButtons',
])

/**
 * An app chord a plugin page forwarded: it acts as the same keys pressed here would, if it is one a page may pass on
 * (`FORWARDED`). Only from the frame that has the focus, right after the person's key press (the caller checks), so it
 * is the person's own key, handed on; it is the client's key table that decides what it does, never the page. The
 * keys typed into the window for `FORWARD_HOLD_MS` after it are dropped, but for a note's: those go into its own field,
 * which runs nothing.
 */
export function forwardedChord(s: Shortcut): Hit | null {
  if (!active || !activeEntry) return null
  const key = { code: s.code, key: '', ctrlKey: s.ctrl, altKey: s.alt, shiftKey: s.shift, metaKey: s.meta, repeat: false }
  const hit = resolve(key, now())
  if (hit?.kind !== 'command' || !FORWARDED.has(hit.id)) return null
  const press = { isTrusted: true, isComposing: false, repeat: false, preventDefault() {}, stopPropagation() {} }
  if (hit.id !== 'fileNotes') typingHeldUntil = Date.now() + FORWARD_HOLD_MS
  return handle(press, hit, active, activeEntry)
}

/** Runs one of the window's commands as its key would: for a menu item that offers the same command. */
export function runCommand(id: Exclude<CommandId, TerminalCommand>): void {
  active?.()[id]?.()
}
