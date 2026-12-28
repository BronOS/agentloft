// One open file's notes in this window: between the page that shows its text, the store, and what core draws beside them.
// The page only says what is selected and where the notes' texts are; what a note says never goes to it.

import type { NoteMark, NotesPage, PageBox, PageNotes, Passage } from '../../plugins/pageFile.ts'
import { MAX_NOTES } from '../../plugins/channel.ts'
import { notesKey } from '../keys.ts'
import { count, newId, notesStore, type FileNotes, type Note, type NotesStore, type Where } from './store.ts'

export interface DeskView {
  /** The page marks notes; without one there is only the comment on the whole file. */
  readonly takes: boolean
  /** What is selected, and where: core's button stands there. */
  readonly selected: { on: Passage; at: PageBox | null } | null
  /** The person is writing a note on this. */
  readonly writing: { on: Passage; at: PageBox | null } | null
  readonly panel: boolean
  /** The note to look at now. `n` grows with each. */
  readonly look: { id: number; n: number } | null
  /** Grows each time the keys are to go to the comment on the whole file. */
  readonly whole: number
  /** Why the notes were not sent. */
  readonly trouble: { title: string; text: string; another: boolean } | null
  /** They are on their way to an agent. */
  readonly sending: boolean
}

export class Desk {
  at: Where
  readonly #store: NotesStore
  readonly #listeners = new Set<() => void>()
  #page: NotesPage | null = null
  #view: DeskView
  /** What the page was told last. */
  #told = ''
  /** The words of the note that is being written: they outlive a hidden overlay. */
  #draft = ''

  constructor(store: NotesStore, at: Where) {
    this.#store = store
    this.at = at
    this.#view = { takes: false, selected: null, writing: null, panel: count(store.get(at)) > 0, look: null, whole: 0, trouble: null, sending: false }
  }

  // ---- for what is drawn ---------------------------------------------------------------------------------------------

  subscribe = (l: () => void): (() => void) => {
    const off = this.#store.subscribe(() => (this.#tell(), l()))
    this.#listeners.add(l)
    return () => {
      off()
      this.#listeners.delete(l)
    }
  }
  view = (): DeskView => this.#view
  notes = (): FileNotes => this.#store.get(this.at)

  #set(v: Partial<DeskView>): void {
    this.#view = { ...this.#view, ...v }
    this.#tell()
    for (const l of this.#listeners) l()
  }

  /** The file has another name: its notes went along already. */
  move(path: string): void {
    if (path === this.at.path) return
    this.at = { ...this.at, path }
    this.#set({})
  }

  // ---- for the page --------------------------------------------------------------------------------------------------

  /** A page of the file is there. */
  open = (page: NotesPage): PageNotes => {
    this.#page = page
    this.#told = ''
    // Whether this one marks notes is its own to say.
    if (this.#view.takes) this.#set({ takes: false, selected: null })
    const mine = () => this.#page === page
    return {
      takes: (on) => {
        if (!mine()) return
        this.#told = ''
        // What the person is writing is theirs, whatever the page does.
        this.#set(on ? { takes: true } : { takes: false, selected: null })
      },
      selected: (on, at) => {
        if (!mine() || !this.#view.takes) return
        const { writing } = this.#view
        // While a note is written the page speaks of its text. One that is gone meanwhile keeps the words it was on.
        if (writing) return this.#set({ writing: { on: on ?? writing.on, at: on ? at : writing.at } })
        this.#set({ selected: on && { on, at } })
      },
      moved: (list) => mine() && this.#moved(list),
      pressed: (id) => mine() && this.look(id, false),
      end: () => {
        if (!mine()) return
        this.#page = null
        this.#set({ takes: false, selected: null })
      },
    }
  }

  #tell(): void {
    const { takes, writing } = this.#view
    if (!this.#page || !takes) return
    const marks: NoteMark[] = this.notes().notes.map((n, i) => ({ id: n.id, number: i + 1, ...n.on }))
    if (writing) marks.push({ id: 0, number: 0, ...writing.on })
    // Not where they are: that is the page's own word.
    const about = JSON.stringify(marks.map((m) => [m.id, m.number]))
    if (about === this.#told) return
    this.#told = about
    this.#page.show(marks)
  }

  #moved(list: Parameters<PageNotes['moved']>[0]): void {
    const by = new Map(list.map((x) => [x.id, x]))
    this.#store.change(this.at, (now) => {
    let changed = false
    const notes = now.notes.map((n): Note => {
      const x = by.get(n.id)
      if (!x) return n
      if ('gone' in x) {
        if (n.gone) return n
        changed = true
        return { ...n, gone: true }
      }
      const { id: _, ...on } = x
      if (!n.gone && same(n.on, on)) return n
      changed = true
      return { ...n, on, gone: false }
    })
    return changed ? { ...now, notes } : now
    })
  }

  // ---- the person's acts ---------------------------------------------------------------------------------------------

  /** Their key: a note on what is selected, or else on the whole file. */
  key(): void {
    if (this.#view.writing) return
    if (this.#view.selected) this.write()
    else this.openPanel(true)
  }

  write(): void {
    const { selected } = this.#view
    if (!selected) return
    this.#draft = ''
    this.#set({ writing: selected, selected: null })
  }

  get draft(): string {
    return this.#draft
  }

  keepDraft(text: string): void {
    this.#draft = text
  }

  cancel(): void {
    this.#set({ writing: null })
  }

  /** Whether it was added: not one without words, nor one too many. */
  add(text: string): boolean {
    const { writing } = this.#view
    const now = this.notes()
    if (!writing || !text.trim() || now.notes.length >= MAX_NOTES) return false
    this.#view = { ...this.#view, writing: null, selected: null, panel: true }
    this.#store.change(this.at, (x) => ({ ...x, notes: [...x.notes, { id: newId(), text: text.trim(), on: writing.on, gone: false }] }))
    this.#set({ trouble: null })
    return true
  }

  edit(id: number, text: string): void {
    if (text.trim()) this.#store.change(this.at, (now) => ({ ...now, notes: now.notes.map((n) => (n.id === id ? { ...n, text: text.trim() } : n)) }))
  }

  /** Answers what puts it back. */
  remove(id: number): () => void {
    const gone = this.notes().notes.filter((n) => n.id === id)
    this.#store.change(this.at, (now) => ({ ...now, notes: now.notes.filter((n) => n.id !== id) }))
    return () => this.#store.back(this.at, { notes: gone, whole: '' })
  }

  setWhole(whole: string): void {
    this.#store.change(this.at, (now) => ({ ...now, whole }))
  }

  openPanel(whole = false): void {
    this.#set({ panel: true, ...(whole ? { whole: this.#view.whole + 1 } : {}) })
  }

  closePanel(): void {
    this.#set({ panel: false })
  }

  /** Shows a note: its card, and with `text` also where it is in the file. */
  look(id: number, text: boolean): void {
    if (text) this.#page?.reveal(id)
    this.#set({ panel: true, look: { id, n: (this.#view.look?.n ?? 0) + 1 } })
  }

  // ---- sending -------------------------------------------------------------------------------------------------------

  trouble(t: DeskView['trouble']): void {
    this.#set({ trouble: t })
  }

  /** Whether this window may send them now: one send at a time, also from a pane that was drawn anew meanwhile. */
  start(): boolean {
    if (this.#view.sending) return false
    this.#set({ sending: true, trouble: null })
    return true
  }

  end(): void {
    this.#set({ sending: false })
  }

  /** The notes as every window left them. */
  latest(): FileNotes {
    return this.#store.now(this.at)
  }

  /** `was` is with the agent, or waits for it, and is no longer here: only what was written since stays. */
  sent(was: FileNotes): void {
    const gone = new Map(was.notes.map((n) => [n.id, n.text]))
    this.#store.change(this.at, (now) => ({ notes: now.notes.filter((n) => gone.get(n.id) !== n.text), whole: now.whole === was.whole ? '' : now.whole }))
    this.#set({ trouble: null })
  }
}

/** The desk of each open file: it outlives its pane, which goes while the overlays are hidden and its page does not. */
const desks = new Map<number, { generation: number; desk: Desk }>()

export function deskOf(f: { id: number; generation: number } & Where, open: Readonly<Record<number, unknown>>): Desk {
  const had = desks.get(f.id)
  if (had?.generation === f.generation) return had.desk
  for (const id of desks.keys()) if (!(id in open)) desks.delete(id)
  const desk = new Desk(notesStore, { project: f.project, path: f.path })
  desks.set(f.id, { generation: f.generation, desk })
  return desk
}

/** Open files have other names now: their notes go along, and so does what is still on its way to an agent. */
export function notesFollow(project: string, moves: readonly { was: string; path: string; file: number; generation: number }[]): void {
  notesStore.follow(project, moves)
  for (const m of moves) {
    const had = desks.get(m.file)
    if (had?.generation === m.generation) had.desk.move(m.path)
  }
}

notesKey.press = (file) => desks.get(file)?.desk.key()

const same = (a: Passage, b: Passage) => a.line === b.line && a.column === b.column && a.endLine === b.endLine && a.endColumn === b.endColumn && a.quote === b.quote
