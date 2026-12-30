// A client's own settings (design 017 §0): how agentloft looks here and the keys it takes, whichever daemon a window is
// on. A browser keeps them itself; the desktop app keeps them for all its windows. A client that has none yet starts
// with the ones its daemon was given before clients kept their own.

import type { CommandId } from './commands.ts'
import type { CloseButton, PluginKey, Preset, Scheme, Settings, Shortcut, Theme } from './protocol.gen.ts'

export interface ClientSettings {
  theme: Theme
  scheme: Scheme
  termFont: string
  /** CSS pixels, 8 to 32. */
  termSize: number
  cursorBlink: boolean
  closeButton: CloseButton
  /** Percent of the window: one of `OVERLAY_SIZES`. */
  overlaySize: number
  /** A panel makes room (only its icons stay) rather than leave the centre less than `centreWidth` by `centreHeight`. */
  panelsMakeRoom: boolean
  /** CSS pixels, within `CENTRE_WIDTH`. */
  centreWidth: number
  /** CSS pixels, within `CENTRE_HEIGHT`. */
  centreHeight: number
  /** Which keys the app takes from programs. */
  preset: Preset
  /** The person's own keys for the app's commands, over the scheme's; null: none. */
  commandKeys: CommandKeys
  /** The person's own keys for plugins' palette actions. */
  pluginKeys: PluginKey[]
}

/** One not named here has its scheme's key. */
export type CommandKeys = Partial<Record<CommandId, Shortcut | null>>

/** The overlay size's steps, in percent of the window. */
export const OVERLAY_SIZES = [100, 90, 80, 70, 60] as const
/** How small the centre may be set to stay, at least and at most, in CSS pixels. */
export const CENTRE_WIDTH = { min: 400, max: 2000 } as const
export const CENTRE_HEIGHT = { min: 160, max: 1200 } as const
export const PRESETS: Record<'mac' | 'other', Preset> = { mac: 'cmd', other: 'ctrl' }
const MAX_PLUGIN_KEYS = 200

export function clientDefaults(mac: boolean): ClientSettings {
  return {
    theme: 'hearth',
    scheme: 'system',
    termFont: 'JetBrains Mono',
    termSize: 13,
    cursorBlink: false,
    closeButton: 'left',
    overlaySize: 90,
    panelsMakeRoom: true,
    centreWidth: 720,
    centreHeight: 300,
    preset: mac ? PRESETS.mac : PRESETS.other,
    commandKeys: {},
    pluginKeys: [],
  }
}

/** What a client with none of its own starts with. */
export function fromDaemon(s: Settings, mac: boolean): ClientSettings {
  const { theme, scheme, termFont, termSize, cursorBlink, closeButton, overlaySize, keyPreset, pluginKeys } = s
  return merge(null, { theme, scheme, termFont, termSize, cursorBlink, closeButton, overlaySize, preset: mac ? keyPreset.mac : keyPreset.other, pluginKeys }, mac)
}

const oneOf =
  <T>(...all: readonly T[]) =>
  (v: unknown): v is T =>
    (all as readonly unknown[]).includes(v)
const text = (v: unknown, max: number): v is string => typeof v === 'string' && v.trim() !== '' && v.length <= max && !/\p{Cc}/u.test(v)
const bool = (v: unknown): v is boolean => typeof v === 'boolean'
const within =
  (r: { min: number; max: number }) =>
  (v: unknown): v is number =>
    Number.isInteger(v) && (v as number) >= r.min && (v as number) <= r.max
const object = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/** With Ctrl, Alt or ⌘, as the recorder makes them: a plain key is the program's. */
const shortcut = (v: unknown): v is Shortcut => object(v) && text(v.code, 32) && bool(v.ctrl) && bool(v.alt) && bool(v.shift) && bool(v.meta) && (v.ctrl || v.alt || v.meta)

/** A command this build does not have may be named (a later version's): it is kept, and no key is it. */
const commandKeys = (v: unknown): v is CommandKeys =>
  object(v) && Object.keys(v).length <= 100 && Object.entries(v).every(([id, s]) => text(id, 32) && (s === null || shortcut(s)))

/** At most `MAX_PLUGIN_KEYS`, one action a chord and one chord an action: any other list is none. */
function pluginKeys(v: unknown): v is PluginKey[] {
  if (!Array.isArray(v) || v.length > MAX_PLUGIN_KEYS) return false
  if (!v.every((k) => object(k) && text(k.plugin, 64) && text(k.action, 40) && shortcut(k.shortcut))) return false
  const keys = v as PluginKey[]
  const chords = new Set(keys.map(({ shortcut: s }) => [s.code, s.ctrl, s.alt, s.shift, s.meta].join()))
  return chords.size === keys.length && new Set(keys.map((k) => `${k.plugin}/${k.action}`)).size === keys.length
}

const CHECKS: { [K in keyof ClientSettings]: (v: unknown) => v is ClientSettings[K] } = {
  // Any theme's name: one this build does not have is drawn as the first.
  theme: (v): v is Theme => typeof v === 'string' && /^[a-z][a-z0-9-]{0,31}$/.test(v),
  scheme: oneOf<Scheme>('system', 'light', 'dark'),
  termFont: (v): v is string => text(v, 80),
  termSize: within({ min: 8, max: 32 }),
  cursorBlink: bool,
  closeButton: oneOf<CloseButton>('left', 'right'),
  overlaySize: oneOf<number>(...OVERLAY_SIZES),
  panelsMakeRoom: bool,
  centreWidth: within(CENTRE_WIDTH),
  centreHeight: within(CENTRE_HEIGHT),
  preset: oneOf<Preset>('cmd', 'ctrl', 'ctrlShift'),
  commandKeys,
  pluginKeys,
}

/** `now` with each field of `change` that is good laid over it; without `now`, over the defaults. What is stored, and
 * what a page hands the app, are both read so. */
export function merge(now: ClientSettings | null, change: unknown, mac: boolean): ClientSettings {
  const out: Record<string, unknown> = { ...(now ?? clientDefaults(mac)) }
  if (object(change)) {
    for (const [key, good] of Object.entries(CHECKS)) if (Object.hasOwn(change, key) && good(change[key])) out[key] = change[key]
  }
  return out as unknown as ClientSettings
}
