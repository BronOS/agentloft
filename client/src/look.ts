// The look: which theme and scheme the page shows, and the resolved colours for xterm.js and the daemon. The page's
// CSS switches by itself (`light-dark()` follows `color-scheme`); the terminal and `client.appearance` need concrete
// colours, which a computed custom property does not give (an unregistered property keeps its `light-dark(…)` text),
// so they are read from the theme data with the scheme resolved here.

import type { ClientAppearanceParams, CloseButton, Scheme } from '@agentloft/sdk/protocol.gen.ts'
import data from '../theme/themes.json'
import type { Palette, Themes } from '../theme/theme-css.ts'

const THEMES = (data as { themes: Themes }).themes
export const THEME_IDS = Object.keys(THEMES)
export const DEFAULT_THEME = THEME_IDS[0]!

export type Look = { theme: string; scheme: Scheme }

const STORED_THEME = 'agentloft.theme'
const STORED_SCHEME = 'agentloft.scheme'
const DARK = '(prefers-color-scheme: dark)'

export function themeName(id: string): string {
  return THEMES[id]?.name ?? id
}

/** `id`, or the first theme for one this build does not have. */
export function knownTheme(id: string): string {
  return Object.hasOwn(THEMES, id) ? id : DEFAULT_THEME
}

/** The look `boot.js` put on the page before it painted. */
export function storedLook(storage: Pick<Storage, 'getItem'>): Look {
  const theme = storage.getItem(STORED_THEME)
  const scheme = storage.getItem(STORED_SCHEME)
  return {
    theme: theme && THEMES[theme] ? theme : DEFAULT_THEME,
    scheme: scheme === 'light' || scheme === 'dark' ? scheme : 'system',
  }
}

export function resolvedScheme(scheme: Scheme): 'light' | 'dark' {
  if (scheme !== 'system') return scheme
  return typeof matchMedia === 'function' && matchMedia(DARK).matches ? 'dark' : 'light'
}

export function palette(look: Look): Palette {
  const t = THEMES[look.theme] ?? THEMES[DEFAULT_THEME]!
  return resolvedScheme(look.scheme) === 'dark' ? t.dark : t.light
}

/** Puts a look on the page and keeps it for `boot.js`, so the next load paints it before any script runs. */
export function applyLook(look: Look, storage: Pick<Storage, 'setItem' | 'removeItem'>): void {
  const root = document.documentElement
  root.dataset.theme = look.theme
  if (look.scheme === 'system') delete root.dataset.scheme
  else root.dataset.scheme = look.scheme
  try {
    storage.setItem(STORED_THEME, look.theme)
    if (look.scheme === 'system') storage.removeItem(STORED_SCHEME)
    else storage.setItem(STORED_SCHEME, look.scheme)
  } catch {
    // A browser that refuses storage still shows the look; only the next load's first paint may differ.
  }
}

/** Which side the ✕ sits on, on every tab and in every frame's header (bar.css, frame.css): only where it is drawn,
 * never where it is in the page, so the keyboard and a screen reader meet it after what it closes either way. */
export function applyCloseButton(root: HTMLElement, side: CloseButton): void {
  root.dataset.close = side
}

/** Calls `onChange` when the system's light or dark changes. */
export function watchSystemScheme(onChange: () => void): () => void {
  if (typeof matchMedia !== 'function') return () => {}
  const q = matchMedia(DARK)
  q.addEventListener('change', onChange)
  return () => q.removeEventListener('change', onChange)
}

/** `#rrggbb`, the form the daemon takes. */
export function hex6(colour: string): string {
  const m = /^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(colour)
  if (!m) return '#000000'
  const h = m[1]!
  if (h.length === 3) return `#${[...h].map((c) => c + c).join('')}`.toLowerCase()
  return `#${h.slice(0, 6)}`.toLowerCase()
}

export function appearanceOf(p: Palette): ClientAppearanceParams {
  return { termFg: hex6(p['term-fg']!), termBg: hex6(p['term-bg']!), cursor: hex6(p['term-cursor']!) }
}

const ANSI = [
  'black',
  'red',
  'green',
  'yellow',
  'blue',
  'magenta',
  'cyan',
  'white',
  'brightBlack',
  'brightRed',
  'brightGreen',
  'brightYellow',
  'brightBlue',
  'brightMagenta',
  'brightCyan',
  'brightWhite',
] as const

export type TerminalTheme = { [K in (typeof ANSI)[number]]: string } & {
  background: string
  foreground: string
  cursor: string
  cursorAccent: string
  selectionBackground: string
}

export function terminalTheme(p: Palette): TerminalTheme {
  const t = {
    background: p['term-bg']!,
    foreground: p['term-fg']!,
    cursor: p['term-cursor']!,
    cursorAccent: p['term-cursor-accent']!,
    selectionBackground: p['term-selection']!,
  } as TerminalTheme
  ANSI.forEach((name, i) => (t[name] = p[`term-ansi-${i}`]!))
  return t
}
