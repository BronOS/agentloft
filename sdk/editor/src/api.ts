// `createEditor`: a file's text in CodeMirror 6, read and kept through `view.file`. What it exports is held to additions
// only within a major (scripts/freeze.mjs).

import { defaultKeymap, history, historyKeymap, indentLess, indentMore, simplifySelection } from '@codemirror/commands'
import { bracketMatching, getIndentUnit, indentOnInput, indentUnit } from '@codemirror/language'
import { closeLintPanel } from '@codemirror/lint'
import { closeSearchPanel, openSearchPanel, searchKeymap } from '@codemirror/search'
import { Annotation, Compartment, EditorSelection, EditorState, Transaction, countColumn, type Extension } from '@codemirror/state'
import { EditorView, highlightActiveLine, highlightActiveLineGutter, highlightSpecialChars, keymap, lineNumbers, getDialog, runScopeHandlers, showDialog, type Command } from '@codemirror/view'
import { view as page } from '../../view/src/index.ts'
import type { OpenFile } from '../../view/src/types.ts'
import { lineBreaks, readBreaks, setBreaks, wholeText } from './breaks.ts'
import { changesTo, indentOf } from './text.ts'
import { languageOf } from './languages.ts'
import { placesIn, takeNotes } from './notes.ts'
import { find } from './search.ts'
import { carets, theme } from './theme.ts'

/** What an editor uses of a file. Your own may stand in for `view.file` with the parts that are not optional here; the editor uses
 * none of the others but `takeNotes`, and takes no notes without it. */
export type EditorFile = Pick<OpenFile, 'name' | 'line' | 'readOnly' | 'text' | 'edited' | 'onLine' | 'onChange'> & Partial<OpenFile>

export interface EditorOptions {
  /** The file to show: `view.file`, of a view with the host `file`. */
  readonly file: EditorFile
  /** CodeMirror extensions of your own, made with the modules this file exports. They go before the editor's. */
  readonly extensions?: Extension
  /**
   * `false`: no line numbers, for a page of prose. One that wants them at times keeps CodeMirror's own in a `Compartment`
   * among its extensions (`view.lineNumbers`, `view.highlightActiveLineGutter`). The numbers of the person's notes stay.
   */
  readonly lineNumbers?: boolean
}

/** An editor on a page. */
export interface Editor {
  /** Resolves once the text is there, also after another try. When it could not be read the editor says so and offers to
   * try again; this rejects when the person closes that instead, or the editor is destroyed before the text is there. */
  readonly ready: Promise<void>
  /** CodeMirror's own view of it. */
  readonly view: EditorView
  /** Gives it the keys. Only in answer to the person: a page that takes the keyboard by itself is paused. */
  focus(): void
  /** Opens find and replace. */
  find(): void
  /** Puts the caret on a line, from 1, and shows it. */
  goToLine(line: number): void
  /** Takes it off the page. What was typed stays with the window. */
  destroy(): void
}

/** Where a note of the person's is in the text, in CodeMirror's positions. */
export interface NotePlace {
  readonly from: number
  readonly to: number
  /** What the person knows it by, from 1. 0: they are writing it now. */
  readonly number: number
  /** The person asks to see this one, for a moment: the editor scrolls to its lines, and you to its place in what you draw. */
  readonly shown?: true
}

/**
 * Where the person's notes are, in the order of their text, for a page that draws lines its own way (a table in place of its
 * text): the editor's marks do not show in there, and it marks the passages itself. Never what a note says. The same list for
 * as long as neither they nor the text changed, so a `StateField` or a plugin of yours can compare two states'.
 */
export function notesIn(state: EditorState): readonly NotePlace[] {
  return placesIn(state)
}

/** The longest text the window keeps, in characters (`view.file.edited`). */
const MAX_TEXT = 16 * 1024 * 1024
/** The class of the dialog that says so. */
const TOO_LONG = 'al-too-long'
const OPENING = 'Opening the file…'
/** How long Tab moves the keys on after an Esc, in milliseconds. */
const TAB_AFTER_ESC = 2000
/** A text the window gave: nobody typed it. */
const given = Annotation.define<true>()

/** Tab: to the next stop, or the lines further in when it is pressed before their text or with several chosen. */
const tab: Command = (v) => {
  const { state } = v
  if (state.readOnly) return false
  const inText = state.selection.ranges.every((r) => {
    const line = state.doc.lineAt(r.head)
    return r.empty && /\S/.test(state.sliceDoc(line.from, r.head).slice(0, 1000))
  })
  if (!inText) return indentMore(v)
  const unit = state.facet(indentUnit)
  const step = getIndentUnit(state)
  const change = state.changeByRange((r) => {
    const line = state.doc.lineAt(r.head)
    const insert = unit === '\t' ? unit : ' '.repeat(step - (countColumn(state.sliceDoc(line.from, r.head), state.tabSize) % step))
    return { changes: { from: r.head, insert }, range: EditorSelection.cursor(r.head + insert.length) }
  })
  v.dispatch(state.update(change, { scrollIntoView: true, userEvent: 'input' }))
  return true
}

/**
 * An editor on `element`, which should have a height, for the page's file: read, shown in the person's colours, and
 * handed to the window as they type. Find and replace, go to line, undo, the colours of common languages and the marks of
 * the person's notes are in it.
 */
export function createEditor(element: HTMLElement, options: EditorOptions): Editor {
  const { file } = options
  const root = document.documentElement
  const forced = matchMedia('(forced-colors: active)')
  const still = matchMedia('(prefers-reduced-motion: reduce)')
  const locked = new Compartment()
  const scheme = new Compartment()
  const caret = new Compartment()
  const language = new Compartment()
  const indent = new Compartment()
  const noted = new Compartment()
  const isDark = () => EditorView.darkTheme.of(root.getAttribute('data-scheme') === 'dark')
  // A phone's own keyboard stays down over a text that cannot be changed; the caret still walks through it.
  const lock = (on: boolean) => (on ? [EditorState.readOnly.of(true), EditorView.contentAttributes.of({ inputmode: 'none' })] : [])
  const ends = new AbortController()
  const { signal } = ends
  let shown = false

  const tooLong = EditorState.transactionFilter.of((tr) => {
    if (!tr.docChanged || tr.annotation(given) || tr.newDoc.length + tr.newDoc.lines - 1 <= MAX_TEXT) return tr
    // Said once, however many keys are refused while it is up.
    queueMicrotask(() => signal.aborted || getDialog(v, TOO_LONG) !== null || showDialog(v, { class: TOO_LONG, label: 'The text would be longer than 16 MB, so it stays as it was.' }))
    return []
  })

  const v = new EditorView({
    parent: element,
    state: EditorState.create({
      extensions: [
        options.extensions ?? [],
        locked.of(lock(true)),
        scheme.of(isDark()),
        caret.of(carets(forced.matches, still.matches)),
        language.of([]),
        indent.of([]),
        lineBreaks,
        tooLong,
        history(),
        noted.of([]),
        options.lineNumbers === false ? [] : [lineNumbers(), highlightActiveLineGutter()],
        highlightActiveLine(),
        highlightSpecialChars(),
        bracketMatching(),
        indentOnInput(),
        find,
        theme,
        EditorState.tabSize.of(2),
        EditorState.phrases.of({ go: 'Go' }),
        EditorView.contentAttributes.of((w) => ({
          'aria-label': `${file.name}: text`,
          // Already in the Tab order as a text one types in; said so for what reads the page, the scroller around it.
          tabindex: '0',
          ...(w.state.readOnly ? {} : { 'aria-description': 'Press Escape, then Tab, to leave the text.' }),
        })),
        keymap.of([
          { key: 'Tab', run: tab, shift: (w) => !w.state.readOnly && indentLess(w) },
          // Of a file that can be changed the window has this one; else the browser would save the page.
          { key: 'Mod-s', run: () => true },
          ...searchKeymap,
          ...historyKeymap,
          ...defaultKeymap,
        ]),
        EditorView.updateListener.of((u) => {
          if (!shown || file.readOnly || !u.docChanged || u.transactions.every((tr) => tr.annotation(given))) return
          file.edited(wholeText(u.state))
        }),
      ],
    }),
  })
  // Until the text is there, words in its place: an empty document with a caret would be a file with nothing in it.
  const wait = document.createElement('div')
  wait.className = 'al-wait'
  wait.setAttribute('role', 'status')
  const waiting = (words: string | null) => {
    wait.textContent = words
    v.dom.toggleAttribute('data-waiting', words !== null)
    if (words === null) wait.remove()
    else v.dom.append(wait)
  }
  waiting(OPENING)
  // Fetched beside the text, when the name alone tells the language.
  void languageOf(file.name, '')?.load().catch(() => {})
  // Safari gives a pressed button no focus and takes it from the field: with every engine the field keeps it.
  v.dom.addEventListener('mousedown', (e) => {
    if (e.target instanceof Element && e.target.closest('.cm-panels button') !== null) e.preventDefault()
  })
  // A page may send no form: its frame's sandbox stops one before the page hears of it.
  v.dom.addEventListener('click', (e) => {
    const form = e.target instanceof HTMLButtonElement && e.target.type === 'submit' ? e.target.form : null
    if (form === null) return
    e.preventDefault()
    form.dispatchEvent(new Event('submit', { cancelable: true }))
  })

  /** Another text in place of the one there. The caret, the scroll and what can be undone stay with the text around them;
   * the change itself cannot be undone, since that would put an old text over somebody's newer one. */
  const show = (text: string) => {
    const { plain, breaks } = readBreaks(text)
    v.dispatch({
      changes: changesTo(v.state.doc, plain),
      effects: setBreaks.of(breaks),
      annotations: [given.of(true), Transaction.addToHistory.of(false)],
    })
  }

  const goToLine = (line: number) => {
    const { doc } = v.state
    const at = doc.line(Math.min(Math.max(1, Math.trunc(line) || 1), doc.lines)).from
    v.dispatch({ selection: { anchor: at }, effects: EditorView.scrollIntoView(at, { y: 'start', yMargin: v.scrollDOM.clientHeight / 3 }) })
  }

  const notes = takeNotes(v, file, (e) => v.dispatch({ effects: noted.reconfigure(e) }))

  /** The page has the keys, and nothing on it does: they are the text's. */
  const takeKeys = () => {
    if (document.hasFocus() && (document.activeElement === null || document.activeElement === document.body)) v.focus()
  }
  let asking = 0
  /** WebKit refuses them to a text that has just come into sight, for longer than it takes to draw it: asked again until the
   * text has them, for a second at most. */
  const askForKeys = () => {
    cancelAnimationFrame(asking)
    const until = performance.now() + 1000
    const ask = () => {
      takeKeys()
      if (!v.hasFocus && !signal.aborted && performance.now() < until) asking = requestAnimationFrame(ask)
    }
    ask()
  }

  let there!: () => void
  let lost!: (e: unknown) => void
  const ready = new Promise<void>((resolve, reject) => {
    there = resolve
    lost = reject
  })
  // The editor says so itself: nobody has to listen.
  ready.catch(() => {})

  const load = async () => {
    const text = await file.text({ signal, timeoutMs: 60_000 })
    if (signal.aborted) return
    show(text)
    shown = true
    waiting(null)
    const first = v.state.doc.line(1).text
    v.dispatch({ effects: [locked.reconfigure(lock(file.readOnly)), indent.reconfigure(indentUnit.of(indentOf(v.state.doc)))] })
    if (file.line !== undefined) goToLine(file.line)
    notes.ready()
    askForKeys()
    there()
    // The text is there without its colours, also when they cannot come.
    void languageOf(file.name, first)
      ?.load()
      .then((l) => signal.aborted || v.dispatch({ effects: language.reconfigure(l) }), () => {})
  }
  const failed = (e: unknown) => {
    if (signal.aborted) return
    waiting('The text could not be read.')
    const { result } = showDialog(v, { label: `The file could not be read: ${e instanceof Error ? e.message : String(e)}`, submitLabel: 'Try again' })
    void result.then((again) => {
      if (signal.aborted) return
      if (again === null) lost(e)
      else {
        waiting(OPENING)
        load().catch(failed)
      }
    })
  }

  const changes = file.onChange((text) => shown && show(text))
  const lines = file.onLine((line) => shown && goToLine(line))
  /** Esc with the keys on `at`, in the editor. The page module asks before CodeMirror hears of the key, and CodeMirror
   * leaves alone a key that was used: so in the text its keymaps run here, a plugin's bindings among them. */
  const used = (at: Element) => {
    if (v.contentDOM.contains(at)) return runScopeHandlers(v, new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape' }), 'editor')
    // The list of problems listens for the key on itself.
    if (at.closest('.cm-panel-lint') === null) return closeSearchPanel(v) || simplifySelection(v)
    closeLintPanel(v)
    v.focus()
    return true
  }
  const escape = page.onEscape(() => {
    const at = document.activeElement
    if (!v.dom.contains(at)) return false
    const dialog = at!.closest('.cm-dialog')
    if (dialog !== null) {
      // A dialog's own form closes it; from its close button, which is outside the form, that button does.
      if (at!.closest('form') === null) dialog.querySelector<HTMLElement>('.cm-dialog-close')?.click()
      return true
    }
    if (!used(at!)) return false
    v.setTabFocusMode(TAB_AFTER_ESC)
    return true
  })
  const looks = new MutationObserver(() => v.dispatch({ effects: scheme.reconfigure(isDark()) }))
  looks.observe(root, { attributes: true, attributeFilter: ['data-scheme'] })
  for (const m of [forced, still]) m.addEventListener('change', () => v.dispatch({ effects: caret.reconfigure(carets(forced.matches, still.matches)) }), { signal })
  addEventListener('focus', askForKeys, { signal })

  load().catch(failed)

  return {
    ready,
    view: v,
    focus: () => v.focus(),
    find: () => void openSearchPanel(v),
    goToLine,
    destroy() {
      ends.abort()
      lost(new Error('the editor was closed'))
      for (const r of [changes, lines, escape]) r.dispose()
      looks.disconnect()
      notes.dispose()
      v.destroy()
    },
  }
}
