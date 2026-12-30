// The person's notes in the editor: their marks in the text, which move with it, a number beside each noted line, and what
// is selected, for core's own button and field (`view.file.takeNotes`).

import { RangeSet, StateEffect, StateField, type EditorState, type Extension, type Text } from '@codemirror/state'
import { Decoration, EditorView, GutterMarker, ViewPlugin, gutter, type BlockInfo, type DecorationSet, type ViewUpdate } from '@codemirror/view'
import { MAX_QUOTE } from '../../view/src/taker.ts'
import type { FileNote, FilePassage, NoteReports } from '../../view/src/types.ts'
import type { EditorFile, NotePlace } from './api.ts'

/** How long a note the person asked to see stands out, in milliseconds. */
const FLASH = 900

/** A note's place. `gone`: its text is no more, and it was at `from`. */
export interface Mark {
  readonly id: number
  readonly number: number
  readonly from: number
  readonly to: number
  /** How long its text is, or was: the quote holds only the beginning of a long one. */
  readonly size: number
  readonly quote: string
  readonly gone: boolean
}

interface Marks {
  readonly list: readonly Mark[]
  readonly flash: number | null
  readonly drawn: DecorationSet
}

/** The passage from `from` to `to`, as the window takes it. */
export function passageOf(doc: Text, from: number, to: number): FilePassage {
  const a = doc.lineAt(from)
  const b = doc.lineAt(to)
  return { line: a.number, column: from - a.from, endLine: b.number, endColumn: to - b.from, quote: doc.sliceString(from, Math.min(to, from + MAX_QUOTE), '\n') }
}

function offset(doc: Text, line: number, column: number): number {
  const l = doc.line(Math.min(Math.max(1, line), doc.lines))
  return Math.min(l.from + column, l.to)
}

/** Where a note is in this text: at its line, else the same words nearest to it, else gone. */
export function anchor(doc: Text, n: FileNote): Mark {
  const { id, number, quote } = n
  const near = offset(doc, n.line, n.column)
  const mark = (from: number, to: number, gone: boolean): Mark => ({ id, number, from, to, size: gone ? quote.length : to - from, quote, gone })
  const found = (from: number) => {
    const end = from + quote.length
    // Of a long passage only the beginning is known: it ends as many lines on as it did, and one within a line is as long.
    const first = doc.lineAt(from)
    const column = n.endLine === n.line ? from - first.from + n.endColumn - n.column : n.endColumn
    const to = quote.length < MAX_QUOTE ? end : Math.max(end, offset(doc, first.number + n.endLine - n.line, column))
    return mark(from, to, false)
  }
  if (quote === '') return mark(near, near, true)
  if (doc.sliceString(near, near + quote.length, '\n') === quote) return found(near)
  const text = doc.sliceString(0, doc.length, '\n')
  const before = text.lastIndexOf(quote, near)
  const after = text.indexOf(quote, near)
  if (before < 0 && after < 0) return mark(near, near, true)
  return found(before < 0 || (after >= 0 && after - near < near - before) ? after : before)
}

/** The passage in a selection: the spaces and line ends around it are nobody's meaning. Null when that is all there is. */
export function trimmed(doc: Text, from: number, to: number): { from: number; to: number } | null {
  let a = from
  let b = to
  const space = (at: number) => /\s/.test(doc.sliceString(at, at + 1, '\n'))
  while (a < b && space(a)) a++
  while (b > a && space(b - 1)) b--
  return a < b ? { from: a, to: b } : null
}

const setNotes = StateEffect.define<readonly FileNote[]>()
export const setFlash = StateEffect.define<number | null>()

const looks = {
  note: Decoration.mark({ class: 'al-note' }),
  writing: Decoration.mark({ class: 'al-note al-writing' }),
  flash: Decoration.mark({ class: 'al-note al-flash' }),
}

function drawn(list: readonly Mark[], flash: number | null): DecorationSet {
  return Decoration.set(
    list.filter((m) => !m.gone).map((m) => (m.id === flash ? looks.flash : m.number === 0 ? looks.writing : looks.note).range(m.from, m.to)),
    true,
  )
}

export const marks = StateField.define<Marks>({
  create: () => ({ list: [], flash: null, drawn: Decoration.none }),
  update(was, tr) {
    let { list, flash } = was
    if (tr.docChanged) {
      list = list.map((m) => {
        const from = tr.changes.mapPos(m.from, m.gone ? -1 : 1)
        const to = tr.changes.mapPos(m.to, -1)
        if (!m.gone && from < to) return { ...m, from, to, size: to - from, quote: tr.newDoc.sliceString(from, Math.min(to, from + MAX_QUOTE), '\n') }
        // An undo may have brought its text back where it was, with more around it.
        let at = Math.min(from, to)
        let back = false
        let end = 0
        tr.changes.iterChanges((_a, _b, start, stop, put) => {
          if (back || start > at || stop < at || m.quote === '') return
          const i = put.sliceString(0, put.length, '\n').indexOf(m.quote)
          if (i >= 0) [at, end, back] = [start + i, Math.min(start + i + m.size, stop), true]
        })
        return { ...m, from: at, to: back ? end : at, gone: !back }
      })
    }
    for (const e of tr.effects) {
      if (e.is(setFlash)) flash = e.value
      if (!e.is(setNotes)) continue
      const have = new Map(list.map((m) => [m.id, m]))
      list = e.value.map((n) => {
        const m = n.number === 0 ? undefined : have.get(n.id)
        return m ? { ...m, number: n.number } : anchor(tr.newDoc, n)
      })
    }
    return list === was.list && flash === was.flash ? was : { list, flash, drawn: drawn(list, flash) }
  },
  provide: (f) => EditorView.decorations.from(f, (m) => m.drawn),
})

const places = new WeakMap<Marks, readonly NotePlace[]>()
const NO_PLACES: readonly NotePlace[] = []

/** Where the notes are, in the order of their text: the same list while it is the same (`notesIn` of api.ts). */
export function placesIn(state: EditorState): readonly NotePlace[] {
  const now = state.field(marks, false)
  if (now === undefined) return NO_PLACES
  let at = places.get(now)
  if (at === undefined) {
    at = now.list
      .filter((m) => !m.gone)
      .map(({ id, from, to, number }) => ({ from, to, number, ...(id === now.flash ? { shown: true as const } : {}) }))
      .sort((a, b) => a.from - b.from || a.to - b.to)
    places.set(now, at)
  }
  return at
}

class Numbers extends GutterMarker {
  readonly notes: readonly { id: number; number: number }[]
  readonly press: (id: number) => void
  /** Beside a drawn block, which gathers the notes of all its lines: they go into rows, or they would widen the gutter. */
  readonly rows: boolean
  constructor(notes: readonly { id: number; number: number }[], press: (id: number) => void, rows = false) {
    super()
    this.notes = notes
    this.press = press
    this.rows = rows
  }
  override eq(other: Numbers) {
    return this.rows === other.rows && this.notes.length === other.notes.length && this.notes.every((n, i) => n.id === other.notes[i]!.id && n.number === other.notes[i]!.number)
  }
  override toDOM() {
    const at = document.createElement('span')
    if (this.rows) at.className = 'al-rows'
    for (const { id, number } of this.notes) {
      // The gutters are hidden from what reads the page, which has the notes' own list beside the text.
      const b = document.createElement('button')
      b.type = 'button'
      b.tabIndex = -1
      b.className = 'al-num'
      b.textContent = String(number)
      b.title = `Note ${number}`
      b.addEventListener('mousedown', (e) => e.preventDefault())
      b.addEventListener('click', () => this.press(id))
      at.append(b)
    }
    return at
  }
}

/** The notes with a number that begin from `from` to `to`, by their numbers. */
export function numbered(state: EditorState, from = 0, to = state.doc.length): Mark[] {
  return state.field(marks).list.filter((m) => !m.gone && m.number !== 0 && m.from >= from && m.from <= to).sort((a, b) => a.number - b.number)
}

function numbers(state: EditorState, press: (id: number) => void): RangeSet<GutterMarker> {
  const lines = new Map<number, Mark[]>()
  for (const m of numbered(state)) {
    const at = state.doc.lineAt(m.from).from
    lines.set(at, [...(lines.get(at) ?? []), m])
  }
  return RangeSet.of([...lines].map(([at, notes]) => new Numbers(notes, press).range(at)), true)
}

/** Beside a block that is drawn in place of lines, the numbers of the notes in it. One drawn between two lines has none: they
 * stand beside the lines. */
function blockNumbers(state: EditorState, block: BlockInfo, press: (id: number) => void): GutterMarker | null {
  const notes = block.length === 0 ? [] : numbered(state, block.from, block.to)
  return notes.length === 0 ? null : new Numbers(notes, press, true)
}

/** The selection and the marks, told to the window as they change. */
class Teller {
  private readonly view: EditorView
  private readonly reports: () => NoteReports | null
  private told = 'null'
  private places = ''
  private dragging = false
  private readonly ends = new AbortController()

  constructor(view: EditorView, reports: () => NoteReports | null) {
    this.view = view
    this.reports = reports
    const { signal } = this.ends
    // What is selected is told once the button is let go: core's button would jump about under the pointer.
    view.contentDOM.addEventListener('mousedown', (e) => e.button === 0 && (this.dragging = true), { signal })
    for (const type of ['mouseup', 'blur'] as const) {
      addEventListener(
        type,
        () => {
          if (!this.dragging) return
          this.dragging = false
          this.look()
        },
        { signal },
      )
    }
    view.scrollDOM.addEventListener('scroll', () => this.look(), { signal, passive: true })
    this.look()
  }

  update(u: ViewUpdate) {
    if (u.docChanged || u.startState.field(marks) !== u.state.field(marks)) this.tellPlaces()
    if (u.docChanged || u.selectionSet || u.geometryChanged || u.startState.field(marks) !== u.state.field(marks)) this.look()
  }

  private tellPlaces() {
    const { doc } = this.view.state
    const list = this.view.state.field(marks).list.filter((m) => m.number !== 0)
    const now = list.map((m) => (m.gone ? { id: m.id, gone: true as const } : { id: m.id, ...passageOf(doc, m.from, m.to) }))
    const text = JSON.stringify(now)
    if (text === this.places) return
    this.places = text
    // Not while the view is being updated: the window may answer at once.
    queueMicrotask(() => this.ends.signal.aborted || this.reports()?.moved(now))
  }

  private look() {
    this.view.requestMeasure({
      key: this,
      read: (v) => {
        const { doc, selection } = v.state
        const writing = v.state.field(marks).list.find((m) => m.number === 0)
        const { from, to } = selection.main
        const at = writing ? (writing.gone ? null : writing) : this.dragging ? null : trimmed(doc, from, to)
        if (at === null) return null
        // Lines out of sight are not drawn: their height is known all the same.
        const top = v.documentTop + v.lineBlockAt(at.from).top
        const bottom = v.documentTop + v.lineBlockAt(at.to).bottom
        const left = v.coordsAtPos(at.from, 1)?.left ?? v.contentDOM.getBoundingClientRect().left
        return { passage: passageOf(doc, at.from, at.to), box: { left: Math.round(left), top: Math.round(top), bottom: Math.round(bottom) } }
      },
      write: (got) => {
        const text = JSON.stringify(got)
        if (text === this.told || this.ends.signal.aborted) return
        this.told = text
        this.reports()?.selected(got?.passage ?? null, got?.box)
      },
    })
  }

  destroy() {
    this.ends.abort()
  }
}

/** Takes the file's notes for an editor. `set` puts an extension in the place kept for it, before the line numbers. */
export function takeNotes(v: EditorView, file: EditorFile, set: (e: Extension) => void): { ready(): void; dispose(): void } {
  // A page may give the editor a file of its own making, which knows nothing of notes.
  if (typeof file.takeNotes !== 'function') return { ready() {}, dispose() {} }
  let reports: NoteReports | null = null
  let last: readonly FileNote[] | null = null
  /** The text is there: before that there is nothing to mark. */
  let there = false
  let on = false
  let flash: ReturnType<typeof setTimeout> | undefined
  const press = (id: number) => reports?.pressed(id)
  const parts: Extension = [
    marks,
    gutter({
      class: 'al-notes',
      markers: (w) => numbers(w.state, press),
      widgetMarker: (w, _, block) => blockNumbers(w.state, block, press),
      renderEmptyElements: false,
    }),
    ViewPlugin.define((w) => new Teller(w, () => reports)),
  ]
  const draw = () => {
    if (!there) return
    if ((last !== null) !== on) {
      on = last !== null
      set(on ? parts : [])
    }
    if (last !== null) v.dispatch({ effects: setNotes.of(last) })
  }
  reports = file.takeNotes({
    show(notes) {
      last = notes
      draw()
    },
    reveal(id) {
      const m = v.state.field(marks, false)?.list.find((x) => x.id === id && !x.gone)
      if (!m) return
      clearTimeout(flash)
      v.dispatch({ effects: [setFlash.of(id), EditorView.scrollIntoView(m.from, { y: 'center' })] })
      flash = setTimeout(() => v.state.field(marks, false) && v.dispatch({ effects: setFlash.of(null) }), FLASH)
    },
  })
  return {
    ready() {
      there = true
      draw()
    },
    dispose() {
      clearTimeout(flash)
      reports?.dispose()
    },
  }
}
