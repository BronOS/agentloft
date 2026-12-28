// One subject's notes in this window: between the page that shows its text, the store, and what core draws beside them.
// The page only says what is selected and where the notes' texts are; what a note says never goes to it.

import type { NoteMark, NotesPage, PageBox, PageNotes } from '../plugins/pageFile.ts'
import { MAX_NOTES } from '../plugins/channel.ts'
import { count, newId, type Note, type Notes, type NotesStore } from './store.ts'
import type { Place, Subject } from './subject.ts'

export interface DeskView<P extends Place = Place> {
  /** The page marks notes; without one there is only the comment on the whole. */
  readonly takes: boolean
  /** What is selected, and where: core's button stands there. */
  readonly selected: { on: P; at: PageBox | null } | null
  /** The person is writing a note on this. */
  readonly writing: { on: P; at: PageBox | null } | null
  readonly panel: boolean
  /** The note to look at now. `n` grows with each. */
  readonly look: { id: number; n: number } | null
  /** Grows each time the keys are to go to the comment on the whole. */
  readonly whole: number
  /** Why the notes were not sent. */
  readonly trouble: { title: string; text: string; another: boolean } | null
  /** They are on their way to an agent. */
  readonly sending: boolean
}

export class Desk<P extends Place = Place> {
  subject: Subject<P>
  readonly #store: NotesStore
  readonly #listeners = new Set<() => void>()
  #page: NotesPage<P> | null = null
  #view: DeskView<P>
  /** What the page was told last. */
  #told = ''
  /** The words of the note that is being written: they outlive a hidden overlay. */
  #draft = ''

  constructor(store: NotesStore, subject: Subject<P>) {
    this.#store = store
    this.subject = subject
    this.#view = { takes: false, selected: null, writing: null, panel: count(store.get(subject)) > 0, look: null, whole: 0, trouble: null, sending: false }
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
  view = (): DeskView<P> => this.#view
  /** Whether something draws it now: else nobody sees the notice of a send that failed. */
  get onShow(): boolean {
    return this.#listeners.size > 0
  }
  notes = (): Notes<P> => this.#store.get(this.subject)

  #set(v: Partial<DeskView<P>>): void {
    this.#view = { ...this.#view, ...v }
    this.#tell()
    for (const l of this.#listeners) l()
  }

  /** The subject has another name: its notes went along already. */
  move(to: Subject<P>): void {
    if (to.key === this.subject.key) return
    this.subject = to
    this.#set({})
  }

  // ---- for the page --------------------------------------------------------------------------------------------------

  /** A page that shows the subject is there. */
  open = (page: NotesPage<P>): PageNotes<P> => {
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
        if (writing) return this.#set({ writing: { on: on ? this.#on(writing.on, on) : writing.on, at: on ? at : writing.at } })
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

  /** Where a note is now, as the page says. */
  #on(was: P, now: P): P {
    return this.subject.fixed ? { ...now, quote: was.quote } : now
  }

  #tell(): void {
    const { takes, writing } = this.#view
    if (!this.#page || !takes) return
    const marks: NoteMark<P>[] = this.notes().notes.map((n, i) => ({ id: n.id, number: i + 1, ...n.on }))
    if (writing) marks.push({ id: 0, number: 0, ...writing.on })
    // Not where they are: that is the page's own word.
    const about = JSON.stringify(marks.map((m) => [m.id, m.number]))
    if (about === this.#told) return
    this.#told = about
    this.#page.show(marks)
  }

  #moved(list: Parameters<PageNotes<P>['moved']>[0]): void {
    const by = new Map(list.map((x) => [x.id, x]))
    this.#store.change(this.subject, (now) => {
    let changed = false
    const notes = now.notes.map((n): Note<P> => {
      const x = by.get(n.id)
      if (!x) return n
      if ('gone' in x) {
        if (n.gone) return n
        changed = true
        return { ...n, gone: true }
      }
      const { id: _, ...place } = x
      const on = this.#on(n.on, place as unknown as P)
      if (!n.gone && same(n.on, on)) return n
      changed = true
      return { ...n, on, gone: false }
    })
    return changed ? { ...now, notes } : now
    })
  }

  // ---- the person's acts ---------------------------------------------------------------------------------------------

  /** Their key: a note on what is selected, or else on the whole. */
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
    this.#store.change(this.subject, (x) => ({ ...x, notes: [...x.notes, { id: newId(), text: text.trim(), on: writing.on, gone: false }] }))
    this.#set({ trouble: null })
    return true
  }

  edit(id: number, text: string): void {
    if (text.trim()) this.#store.change(this.subject, (now) => ({ ...now, notes: now.notes.map((n) => (n.id === id ? { ...n, text: text.trim() } : n)) }))
  }

  /** Answers what puts it back. */
  remove(id: number): () => void {
    const gone = this.notes().notes.filter((n) => n.id === id)
    this.#store.change(this.subject, (now) => ({ ...now, notes: now.notes.filter((n) => n.id !== id) }))
    return () => this.#store.back(this.subject, { notes: gone, whole: '' })
  }

  setWhole(whole: string): void {
    this.#store.change(this.subject, (now) => ({ ...now, whole }))
  }

  openPanel(whole = false): void {
    this.#set({ panel: true, ...(whole ? { whole: this.#view.whole + 1 } : {}) })
  }

  closePanel(): void {
    this.#set({ panel: false })
  }

  /** Shows a note: its card, and with `text` also where it is in the page. */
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
  latest(): Notes<P> {
    return this.#store.now(this.subject)
  }

  /** `was` is with the agent, or waits for it, and is no longer here: only what was written since stays. */
  sent(was: Notes<P>): void {
    const gone = new Map(was.notes.map((n) => [n.id, n.text]))
    this.#store.change(this.subject, (now) => ({ notes: now.notes.filter((n) => gone.get(n.id) !== n.text), whole: now.whole === was.whole ? '' : now.whole }))
    this.#set({ trouble: null })
  }
}

/** Whether a place the page tells is the one the note has. */
const same = <P extends Place>(was: P, now: P) => Object.entries(now).every(([k, v]) => was[k as keyof P] === v)
