// The one file a view's page may have (ADR 0056), as its pane gives it to the page's frame. The page asks by "text" or
// "bytes" alone, and hands over what the person typed; which file that is, and how it is read and saved, stays with the
// window.

import type { JsonValue } from '@agentloft/sdk/protocol.gen.ts'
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

/** A passage of the file's text as its page tells it: lines from 1, columns from 0, the end just after its last character. */
export interface Passage {
  line: number
  column: number
  endLine: number
  endColumn: number
  /** Of a longer one the first `MAX_QUOTE` characters. */
  quote: string
}

/** A passage of a page's own text, for a view that takes notes: its place among all characters of that text, from 0, the end
 * just after its last. */
export interface TextPassage {
  start: number
  end: number
  /** As in `Passage`. */
  quote: string
}

/** Whether a page speaks of its file's lines, or of its own text. */
export const inFile = (p: Passage | TextPassage): p is Passage => 'line' in p

/** A note as the page marks it: never what it says. `number` 0: the person is writing it. */
export type NoteMark<P = Passage> = P & { id: number; number: number }

/** Where something is in the page's own viewport, in CSS pixels. */
export interface PageBox {
  left: number
  top: number
  bottom: number
}

/** A page, as the keeper of the notes on what it shows reaches it. `P`: where a note is, there. */
export interface NotesPage<P = Passage> {
  /** All notes there are; null: none are written here. */
  show(notes: NoteMark<P>[] | null): void
  reveal(id: number): void
}

/** What a page tells of the notes, for as long as it lives. */
export interface PageNotes<P = Passage> {
  takes(on: boolean): void
  selected(passage: P | null, at: PageBox | null): void
  moved(notes: readonly (({ id: number } & P) | { id: number; gone: true })[]): void
  pressed(id: number): void
  end(): void
}

/** Takes the notes on what a view's page shows, for as long as the page lives. */
export type TakesNotes = (page: NotesPage<TextPassage>) => PageNotes<TextPassage>

/** A link that the person followed in a page, checked. */
export interface Link {
  /** From the file's folder, or from the project's with a `/` in front; or a web address. */
  path: string
  line?: number
  split?: boolean
}

/** What a page may have of what lies near its file (ADR 0079), and the little it keeps for the next page. The answers say no
 * more than the page may hear: of a file that is not there, one word whatever the reason. */
export interface PageNear {
  picture(path: string, signal: AbortSignal): Promise<{ bytes: ArrayBuffer; type: string } | { error: PageError }>
  hasFiles(paths: string[], signal: AbortSignal): Promise<{ there: boolean[] } | { error: PageError }>
  /** `acted`: with an act of the person's surely made in the page, that nothing else came of; else they are asked. When `signal`
   * ends it, no question stays open. Null: it is open. */
  follow(link: Link, acted: boolean, signal: AbortSignal): Promise<PageError | null>
  /** `acted`: as in `follow`. */
  addPicture(name: string, bytes: ArrayBuffer, acted: boolean, signal: AbortSignal): Promise<{ path: string } | { error: PageError }>
  kept(): JsonValue | undefined
  keep(value: JsonValue): void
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
  readonly near?: PageNear
  /** A page of it is there, and may mark the person's notes. */
  notes?(page: NotesPage): PageNotes
  /** Its page is on show. */
  drawn(): void
}
