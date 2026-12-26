// An open file in words: its name, its folder, its size, what shows it.

import type { FileInfo, PluginInfo } from '@agentloft/sdk/protocol.gen.ts'

/** The open files a window knows, by id. */
export type Files = ReadonlyMap<number, FileInfo>

/** A path as its folder, with the last slash, and its name. */
export function parts(path: string): { dir: string; name: string } {
  const at = path.lastIndexOf('/') + 1
  return { dir: path.slice(0, at), name: path.slice(at) }
}

/** A file's name; a guest is told only that one is open, without its path. */
export const fileName = (f: FileInfo | undefined): string => parts(f?.path ?? '').name || 'File'

/** A name's ending (`.sqlite`), or null when it has none: a leading dot begins the name of a hidden file. */
export function ending(name: string): string | null {
  const at = name.lastIndexOf('.')
  return at > 0 && at < name.length - 1 ? name.slice(at) : null
}

const UNITS = ['KB', 'MB', 'GB', 'TB'] as const

/** A size as people say it: "38 KB", "6.2 MB". */
export function sizeWords(bytes: number): string {
  if (bytes < 1024) return bytes === 1 ? '1 byte' : `${bytes} bytes`
  let n = bytes / 1024
  let unit = 0
  // What would round up to 1024 is one of the next unit.
  while (n >= 1023.5 && unit < UNITS.length - 1) {
    n /= 1024
    unit++
  }
  const short = n < 9.95 ? n.toFixed(1).replace(/\.0$/, '') : String(Math.round(n))
  return `${short} ${UNITS[unit]}`
}

/** The name of the plugin whose opener the pane has; null when core shows the file itself. A pane never has a command or
 * the system's app: those are no panes. */
export function openerWords(f: FileInfo, plugins: readonly PluginInfo[] | null): string | null {
  const { opener } = f
  return opener.kind !== 'plugin' ? null : (plugins?.find((p) => p.id === opener.plugin)?.name ?? opener.plugin)
}
