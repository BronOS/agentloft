// What the person dropped on the window. The browser says it only while the `drop` event is handled, so it is read at once;
// the files in a folder come later, one folder after another.

import { UPLOAD_FILES_MAX } from '@agentloft/sdk/protocol.gen.ts'
import type { Item } from './send.ts'

/** One file or folder that was dropped. */
export interface Top {
  file: File | null
  entry: FileSystemEntry | null
}

export const hasFiles = <E extends { dataTransfer: DataTransfer | null }>(e: E): e is E & { dataTransfer: DataTransfer } => e.dataTransfer?.types.includes('Files') === true

export function topsOf(from: DataTransfer): Top[] {
  const tops: Top[] = []
  for (const item of from.items) {
    if (item.kind !== 'file') continue
    const top = { file: item.getAsFile(), entry: item.webkitGetAsEntry?.() ?? null }
    if (top.file !== null || top.entry !== null) tops.push(top)
  }
  return tops
}

/** The most entries that are looked at: folders without end hold no file. */
const MOST_ENTRIES = 60_000

const git = (name: string) => name.toLowerCase() === '.git'
const some = (dir: FileSystemDirectoryReader) => new Promise<FileSystemEntry[]>((resolve, reject) => dir.readEntries(resolve, reject))
const fileOf = (entry: FileSystemFileEntry) => new Promise<File | null>((resolve) => entry.file(resolve, () => resolve(null)))

/** The files in them, with the folders they come in, without `.git`. One more than an upload takes is enough to say that they
 * are too many. `leftOut`: how much of it could not be read. When `signal` ends it, it is not all. */
export async function filesIn(tops: readonly Top[], signal?: AbortSignal): Promise<{ files: Item[]; leftOut: number }> {
  const files: Item[] = []
  let leftOut = 0
  let seen = 0
  const full = () => signal?.aborted === true || files.length > UPLOAD_FILES_MAX || seen > MOST_ENTRIES
  const take = async (entry: FileSystemEntry, path: string): Promise<void> => {
    seen++
    if (full() || git(entry.name)) return
    if (entry.isFile) {
      const file = await fileOf(entry as FileSystemFileEntry)
      if (file) files.push({ path, file })
      else leftOut++
      return
    }
    const dir = (entry as FileSystemDirectoryEntry).createReader()
    try {
      // They come a hundred at a time, until none does.
      for (let more = await some(dir); more.length > 0 && !full(); more = await some(dir)) for (const e of more) await take(e, `${path}/${e.name}`)
    } catch {
      leftOut++
    }
  }
  for (const { file, entry } of tops) {
    if (entry?.isDirectory) await take(entry, entry.name)
    else if (file && !git(file.name)) files.push({ path: file.name, file })
  }
  if (seen > MOST_ENTRIES) throw new Error('there are too many folders in it: drop them one by one')
  return { files, leftOut }
}
