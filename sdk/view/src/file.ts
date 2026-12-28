// `view.file`: the one file a view was opened for (ADR 0056). The window reads it, keeps what the person typed and saves
// it; the page only hands its text over, 100 ms after an edit and at once when the keys leave it, it is hidden or it goes.
//
// Every text the window gives carries a number, `at`. An edit goes back with the number of the text it was typed over, so
// the window can tell one that crossed a newer text on its way from one typed over that newer text.

import { AgentloftError } from '../../src/plugin/errors.ts'
import { Listeners } from './listeners.ts'
import type { FileNote, FilePassage, NoteReports, NoteTaker, OpenFile, PageBox, RequestOptions } from './types.ts'

/** How long after an edit the page hands its text over: with every edit after the first in that time. */
export const HAND_OVER = 100
/** The longest text the window takes, in characters: the most of a file that is shown. It saves 5 MiB. */
export const MAX_TEXT = 16 * 1024 * 1024

/** The longest quote of a passage, in characters. */
export const MAX_QUOTE = 4000

type Moved = Parameters<NoteReports['moved']>[0]

/** What the page sends about its file, reads apart. */
export type FileOut =
  /** The text as the person has it now, typed over the text numbered `at`. */
  | { t: 'edited'; text: string; at: number }
  /** Save it now. `asked`: by the person's key; else they left the page. */
  | { t: 'save'; asked: boolean }
  /** Everything typed until now is handed over: the answer to `flush`. */
  | { t: 'flushed'; id: number }
  /** Whether the page takes notes. */
  | { t: 'takesNotes'; on: boolean }
  | { t: 'selected'; passage: FilePassage | null; at?: PageBox }
  | { t: 'moved'; notes: Moved }
  | { t: 'pressed'; id: number }

export interface FileSide {
  readonly file: OpenFile
  /** The window's `init`. */
  begin(line: number | undefined): void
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
}

export interface FileDeps {
  info(): { readonly name: string; readonly readOnly: boolean }
  read<T extends string | Uint8Array>(form: 'text' | 'bytes', options: RequestOptions | undefined): Promise<T>
  send(m: FileOut): void
}

export function fileSide(d: FileDeps): FileSide {
  let line: number | undefined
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
  let taker: NoteTaker | undefined
  let notes: readonly FileNote[] | null = null
  let moved: Moved | undefined
  let movedTimer: ReturnType<typeof setTimeout> | undefined

  const tellMoved = () => {
    clearTimeout(movedTimer)
    movedTimer = undefined
    if (moved === undefined) return
    d.send({ t: 'moved', notes: moved })
    moved = undefined
  }
  const cut = (p: FilePassage): FilePassage => {
    const { line, column, endLine, endColumn, quote } = p
    return { line, column, endLine, endColumn, quote: quote.slice(0, MAX_QUOTE) }
  }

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
      return d.read<string>('text', options)
    },
    bytes: (options) => d.read<Uint8Array>('bytes', options),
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
    takeNotes(page) {
      taker = page
      d.send({ t: 'takesNotes', on: true })
      page.show(notes)
      // One that is replaced, or done, has nothing more to tell.
      const mine = () => taker === page && notes !== null
      const dispose = () => {
        if (taker !== page) return
        tellMoved()
        taker = undefined
        d.send({ t: 'takesNotes', on: false })
      }
      return {
        selected(passage, at) {
          if (!mine()) return
          d.send({ t: 'selected', passage: passage && cut(passage), ...(passage && at ? { at: { left: at.left, top: at.top, bottom: at.bottom } } : {}) })
        },
        moved(list) {
          if (!mine()) return
          moved = list.map((n) => ('gone' in n ? { id: n.id, gone: true } : { id: n.id, ...cut(n) }))
          movedTimer ??= setTimeout(tellMoved, HAND_OVER)
        },
        pressed(id) {
          if (mine()) d.send({ t: 'pressed', id })
        },
        dispose,
        [Symbol.dispose]: dispose,
      }
    },
  }

  return {
    file,
    begin: (l) => void (line = l),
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
    notes(list) {
      // Of an older list: what it says of the notes is told before the new one is shown.
      tellMoved()
      notes = list
      taker?.show(list)
    },
    reveal: (id) => taker?.reveal(id),
    flush(id) {
      handOver()
      tellMoved()
      d.send({ t: 'flushed', id })
    },
    leave() {
      handOver()
      tellMoved()
      if (unsaved) saveNow(false)
    },
    save() {
      if (at === undefined || d.info().readOnly) return false
      saveNow(true)
      return true
    },
  }
}
