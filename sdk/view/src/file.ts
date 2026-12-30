// `view.file`: the one file a view was opened for (ADR 0056). The window reads it, keeps what the person typed and saves
// it; the page only hands its text over, 100 ms after an edit and at once when the keys leave it, it is hidden or it goes.
//
// Every text the window gives carries a number, `at`. An edit goes back with the number of the text it was typed over, so
// the window can tell one that crossed a newer text on its way from one typed over that newer text.

import { AgentloftError } from '../../src/plugin/errors.ts'
import { Listeners } from './listeners.ts'
import { MAX_QUOTE, notesSide, type NotesOut } from './taker.ts'
import type { FileNote, FilePassage, Json, OpenFile, RequestOptions } from './types.ts'

/** How long after an edit the page hands its text over: with every edit after the first in that time. */
export const HAND_OVER = 100
/** The longest text the window takes, in characters: the most of a file that is shown. It saves 5 MiB. */
export const MAX_TEXT = 16 * 1024 * 1024
/** The most paths one question has. */
export const MAX_PATHS = 200
/** The biggest picture that is saved, in bytes. */
export const MAX_PICTURE = 20 * 1024 * 1024
/** The biggest value that is kept, in bytes of JSON. */
export const MAX_KEPT = 1024
/** How long a picture may take: many of them wait for each other. */
const PICTURE_MS = 60_000

/** What the page sends about its file, reads apart. */
export type FileOut =
  /** The text as the person has it now, typed over the text numbered `at`. */
  | { t: 'edited'; text: string; at: number }
  /** Save it now. `asked`: by the person's key; else they left the page. */
  | { t: 'save'; asked: boolean }
  /** Everything typed until now is handed over: the answer to `flush`. */
  | { t: 'flushed'; id: number }
  /** For the next page of this pane. */
  | { t: 'keep'; value: Json }
  | NotesOut<FilePassage>

/** What the page asks to have of its file, and of what lies near it (ADR 0079): answered by a `read` with the same id. */
export type AskOut = { t: 'read'; form: 'text' | 'bytes' } | { t: 'picture'; path: string } | { t: 'hasFiles'; paths: string[] }
/** What it asks for right after the person's act: answered `done`, for a picture with its path. */
export type ActedOut = { t: 'follow'; path: string; line?: number; split?: true } | { t: 'addPicture'; name: string; bytes: ArrayBuffer }

export interface FileSide {
  readonly file: OpenFile
  /** The window's `init`. */
  begin(line: number | undefined, kept: Json | undefined): void
  /** The window told of another line. */
  line(line: number): void
  /** The text of a read, as it is given to the page. */
  read(text: string, at: number): void
  /** The window has another text. */
  change(text: string, at: number): void
  /** The file's bytes on disk are others than the page read. */
  bytesChanged(): void
  /** The window asks for what is typed and not handed over yet. */
  flush(id: number): void
  /** The person's notes; null: none are written here. */
  notes(notes: readonly FileNote[] | null): void
  /** The person wants to see this note's text. */
  reveal(id: number): void
  /** The keys leave the page, it is hidden, or it goes. */
  leave(): void
  /** The person asked to save; false when the page cannot change the file. */
  save(): boolean
  /** The person pressed the key for bold; false when the page did not use it. */
  bold(): boolean
}

export interface FileDeps {
  info(): { readonly name: string; readonly readOnly: boolean }
  /** `ms`: the deadline when `options` has none. */
  ask<T extends string | Uint8Array | Blob | boolean[]>(what: string, ask: AskOut, options: RequestOptions | undefined, ms?: number): Promise<T>
  acted(what: string, ask: ActedOut): Promise<string | undefined>
  send(m: FileOut): void
}

const bad = (why: string) => new AgentloftError('badParams', why)

export function fileSide(d: FileDeps): FileSide {
  let line: number | undefined
  let kept: Json | undefined
  /** The number of the text the page shows; none until it has read one. */
  let at: number | undefined
  /** The text the window and the page last agreed on. */
  let known: string | undefined
  let typed: string | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  /** Something went to the window since it was last asked to save. */
  let unsaved = false
  const lines = new Listeners<[number]>()
  const changes = new Listeners<[string]>()
  const bytes = new Listeners<[]>()
  const bolds = new Listeners<[]>()
  const notes = notesSide<FilePassage, FileNote>(d.send, ({ line, column, endLine, endColumn, quote }) => ({ line, column, endLine, endColumn, quote: quote.slice(0, MAX_QUOTE) }))

  const handOver = () => {
    clearTimeout(timer)
    timer = undefined
    if (typed === undefined) return
    const text = typed
    typed = undefined
    known = text
    unsaved = true
    d.send({ t: 'edited', text, at: at! })
  }
  const saveNow = (asked: boolean) => {
    handOver()
    unsaved = false
    d.send({ t: 'save', asked })
  }

  const file: OpenFile = {
    get name() {
      return d.info().name
    },
    get line() {
      return line
    },
    get readOnly() {
      return d.info().readOnly
    },
    text(options) {
      // The answer is the window's text: with what was typed until now.
      handOver()
      return d.ask<string>('view.file.text', { t: 'read', form: 'text' }, options)
    },
    bytes: (options) => d.ask<Uint8Array>('view.file.bytes', { t: 'read', form: 'bytes' }, options),
    onLine: (h) => lines.add(h),
    onChange: (h) => changes.add(h),
    onBytesChange: (h) => bytes.add(h),
    edited(text) {
      if (typeof text !== 'string') throw new AgentloftError('badParams', 'file.edited: text must be a string')
      if (d.info().readOnly) throw new AgentloftError('refused', 'this file cannot be changed here', { reason: 'readOnly' })
      if (at === undefined) {
        throw new AgentloftError('badParams', 'file.edited: read view.file.text() first, so the edit has a text it is based on')
      }
      if (text.length > MAX_TEXT) {
        throw new AgentloftError('limited', 'file.edited: at most 16 MiB of text', { reason: 'tooBig' })
      }
      if (typed === undefined && text === known) return
      typed = text
      timer ??= setTimeout(handOver, HAND_OVER)
    },
    takeNotes: notes.take,
    async picture(path, options) {
      if (typeof path !== 'string') throw bad('file.picture: path must be a string')
      return d.ask<Blob>('view.file.picture', { t: 'picture', path }, options, PICTURE_MS)
    },
    async hasFiles(paths, options) {
      const all = [...paths]
      if (!all.every((p) => typeof p === 'string')) throw bad('file.hasFiles: paths must be strings')
      if (all.length > MAX_PATHS) throw bad(`file.hasFiles: at most ${MAX_PATHS} paths at once`)
      return all.length === 0 ? [] : d.ask<boolean[]>('view.file.hasFiles', { t: 'hasFiles', paths: all }, options)
    },
    async openLink(path, options) {
      if (typeof path !== 'string') throw bad('file.openLink: path must be a string')
      const at = options?.line
      if (at !== undefined && !(Number.isInteger(at) && at >= 1 && at <= 0x7fff_ffff)) throw bad('file.openLink: line is a whole number from 1')
      await d.acted('view.file.openLink', { t: 'follow', path, ...(at === undefined ? {} : { line: at }), ...(options?.split === true ? { split: true } : {}) })
    },
    async savePicture(data, name) {
      if (!(data instanceof Uint8Array) || data.length === 0) throw bad('file.savePicture: bytes is a Uint8Array with a picture in it')
      if (typeof name !== 'string') throw bad('file.savePicture: name must be a string')
      if (d.info().readOnly) throw new AgentloftError('refused', 'this file cannot be changed here', { reason: 'readOnly' })
      if (data.length > MAX_PICTURE) throw new AgentloftError('limited', 'file.savePicture: at most 20 MiB', { reason: 'tooBig' })
      // A copy of these bytes alone: they may be a part of a bigger buffer, which would go along.
      const path = await d.acted('view.file.savePicture', { t: 'addPicture', name, bytes: data.slice().buffer })
      if (path === undefined) throw new AgentloftError('failed', 'the window did not say where the picture is')
      return path
    },
    onBold: (h) => bolds.add(h),
    get kept() {
      return kept
    },
    keep(value) {
      let text: string | undefined
      try {
        text = JSON.stringify(value)
      } catch {
        text = undefined
      }
      if (text === undefined) throw bad('file.keep: the value is not JSON')
      if (new TextEncoder().encode(text).length > MAX_KEPT) throw new AgentloftError('limited', 'file.keep: at most 1 KiB as JSON', { reason: 'tooBig' })
      d.send({ t: 'keep', value: JSON.parse(text) as Json })
    },
  }

  return {
    file,
    begin(l, k) {
      line = l
      kept = k
    },
    line(l) {
      line = l
      lines.emit(l)
    },
    read(text, n) {
      at = n
      known = text
    },
    change(text, n) {
      if (at === undefined) return
      // Typed here meanwhile: it goes to the window as what it is, typed over the older text, and stays on show.
      if (typed !== undefined) return handOver()
      if (text === known) return void (at = n)
      // Nobody shows it: what the page has stays the older text.
      if (changes.size === 0) return
      at = n
      known = text
      changes.emit(text)
    },
    bytesChanged: () => bytes.emit(),
    notes: notes.notes,
    reveal: notes.reveal,
    flush(id) {
      handOver()
      notes.tell()
      d.send({ t: 'flushed', id })
    },
    leave() {
      handOver()
      notes.tell()
      if (unsaved) saveNow(false)
    },
    save() {
      if (at === undefined || d.info().readOnly) return false
      saveNow(true)
      return true
    },
    // One that throws did not use it: the next is asked, and else the key is the app's.
    bold: () =>
      bolds.newest().some((fn) => {
        try {
          return fn() === true
        } catch (e) {
          queueMicrotask(() => {
            throw e
          })
          return false
        }
      }),
  }
}
