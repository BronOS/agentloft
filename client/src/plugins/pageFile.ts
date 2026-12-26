// The one file a view's page may have (ADR 0056), as its pane gives it to the page's frame. The page asks by "text" or
// "bytes" alone; which file that is, and how it is read, stays with the window.

import type { PageError } from './channel.ts'

export type FileForm = 'text' | 'bytes'
export type FileAnswer = { text: string } | { bytes: ArrayBuffer } | { error: PageError }

export interface PageFile {
  /** The pane's generation it belongs to: a view of another one never gets it. */
  readonly generation: number
  readonly name: string
  readonly line?: number
  readonly readOnly: boolean
  read(form: FileForm, signal: AbortSignal): Promise<FileAnswer>
  /** Its page is on show. */
  drawn(): void
}
