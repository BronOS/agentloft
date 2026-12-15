// Which app action a key press is. Cmd shortcuts belong to the app and never reach the shell; everything without
// Cmd goes to xterm.js (Ctrl keys included, so Ctrl+C/Z/D reach the program).

export type Shortcut = 'clear' | 'copy' | 'zoomIn' | 'zoomOut' | 'zoomReset' | 'native' | null

type Key = Pick<KeyboardEvent, 'metaKey' | 'key' | 'code'>

const BY_KEY: Record<string, Shortcut> = { k: 'clear', c: 'copy', '=': 'zoomIn', '+': 'zoomIn', '-': 'zoomOut', '0': 'zoomReset' }
const BY_CODE: Record<string, Shortcut> = { KeyK: 'clear', KeyC: 'copy', Equal: 'zoomIn', Minus: 'zoomOut', Digit0: 'zoomReset' }

/**
 * `null`: not a Cmd key, xterm.js handles it. `native`: a Cmd key the page leaves to the window's menu (paste, quit,
 * select all...), still never sent to the shell. Under a layout whose letters are not Latin (Russian, Greek) the
 * shortcut follows the physical key, as macOS's own menus do.
 */
export function shortcut(e: Key): Shortcut {
  if (!e.metaKey) return null
  const key = e.key.length === 1 && e.key < '\x7f' ? e.key.toLowerCase() : null
  return (key !== null ? BY_KEY[key] : BY_CODE[e.code]) ?? 'native'
}
