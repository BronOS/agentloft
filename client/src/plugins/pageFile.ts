// The one file a view's page may have (ADR 0056), as its pane gives it to the page's frame. The page asks by "text" or
// "bytes" alone, and hands over what the person typed; which file that is, and how it is read and saved, stays with the
// window.

import type { PageError } from './channel.ts'

export type FileForm = 'text' | 'bytes'
/** `at` numbers a text: an edit comes back with the number of the text it was typed over. */
export type FileAnswer = { text: string; at?: number } | { bytes: ArrayBuffer; revision: string } | { error: PageError }

/** A page, as the keeper of its file's text reaches it. */
export interface PageSide {
  /** The page shows this text now, unless something is typed in it. */
  change(text: string, at: number): void
  /** The page hands over what is typed in it; done once it has. */
  flush(): Promise<void>
  /** While its pane closes the page cannot be typed in: it gives the keys up, and may have them again when it stays. */
  hold(on: boolean): void
}

/** What a page does to its file's text, for as long as it lives. */
export interface PageEdits {
  edited(text: string, at: number): void
  /** `asked`: the person just acted in the window; `sure`: they did so in the page itself. */
  save(asked: boolean, sure: boolean): void
  /** The page goes. What it sent before may still come. */
  end(): void
}

export interface PageFile {
  /** The pane's generation it belongs to: a view of another one never gets it. */
  readonly generation: number
  readonly name: string
  readonly line?: number
  readonly readOnly: boolean
  /** What is on disk now, as far as the window has heard; absent when it has not looked. */
  readonly revision?: string
  read(form: FileForm, signal: AbortSignal): Promise<FileAnswer>
  /** A page of its opener is there, the only way in for typed text. */
  open?(page: PageSide): PageEdits
  /** Its page is on show. */
  drawn(): void
}
