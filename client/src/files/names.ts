// An open file in words: its name, its folder, its size, what shows it.

import type { FileInfo, PluginInfo } from '@agentloft/sdk/protocol.gen.ts'

/** The open files a window knows, by id. */
export type Files = ReadonlyMap<number, FileInfo>

/** A path as its folder, with the last slash, and its name. */
export function parts(path: string): { dir: string; name: string } {
  const at = path.lastIndexOf('/') + 1
  return { dir: path.slice(0, at), name: path.slice(at) }
}

/** A file a plugin keeps itself (ADR 0070): its pane has this address in place of a path. */
export interface Own {
  plugin: string
  /** Where it is, in the plugin's own words. */
  within: string | null
  name: string
}

const PLUGIN_FILE = 'plugin://'

/** What an address says; null: it is a path. */
export function ownOf(path: string): Own | null {
  if (!path.startsWith(PLUGIN_FILE)) return null
  // <plugin>/<its key>/<within>/<name>; one asked for by its key alone has no name yet.
  const [plugin = '', , ...rest] = path.slice(PLUGIN_FILE.length).split('/')
  return { plugin, within: rest.length > 1 ? rest[0]! : null, name: rest.at(-1) ?? 'File' }
}

/** What tells one file from another: its path, and of one that a plugin keeps its key there, whatever it is called now. */
export const sameAs = (path: string): string => (ownOf(path) ? path.split('/').slice(0, 4).join('/') : path)

/** Where a file is, for a person: its folder, or the plugin that keeps it and where it is there. */
export function whereIs(path: string, plugins: readonly PluginInfo[] | null): { dir: string; name: string; whole: string } {
  const own = ownOf(path)
  if (!own) return { ...parts(path), whole: path }
  const by = plugins?.find((p) => p.id === own.plugin)?.name ?? own.plugin
  const dir = [by, own.within].map((x) => (x === null ? '' : `${x} › `)).join('')
  return { dir, name: own.name, whole: `${dir}${own.name}` }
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
