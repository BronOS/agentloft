// An author's page with the editor and an extension of its own, type-checked against a release alone (releases.test.ts).

import { createEditor, highlight, language, notesIn, state, view as cm, type Editor, type EditorFile, type NotePlace } from '/sdk/1/editor.js'
import { view } from '/sdk/1/view.js'

await view.ready
const loud = language.syntaxHighlighting(language.HighlightStyle.define([{ tag: highlight.tags.heading, fontSize: '1.4em' }]))
const count = cm.ViewPlugin.define(() => ({ update: (u) => u.docChanged && console.log(u.state.doc.length) }))
if (view.file) {
  const numbers = new state.Compartment()
  const editor: Editor = createEditor(document.body, { file: view.file, extensions: [loud, count, numbers.of([])], lineNumbers: false })
  view.file.onBold(() => editor.view.hasFocus)
  await editor.ready
  editor.goToLine(3)
  editor.view.dispatch({ effects: numbers.reconfigure([cm.lineNumbers(), cm.highlightActiveLineGutter()]) })
  const notes: readonly NotePlace[] = notesIn(editor.view.state)
  console.log(editor.view.state.doc.lines, notes.map((n) => n.number + n.from + n.to))
}

// A file of the page's own making, as one was written before `view.file` could do more: the editor asks for no new part of it.
const nothing = { dispose() {}, [Symbol.dispose]() {} }
const own = {
  name: 'draft.md',
  line: undefined,
  readOnly: false,
  text: async () => '# Draft',
  bytes: async () => new Uint8Array(),
  onLine: () => nothing,
  onChange: () => nothing,
  onBytesChange: () => nothing,
  edited: (text: string) => console.log(text.length),
  takeNotes: () => ({ selected() {}, moved() {}, pressed() {}, ...nothing }),
}
createEditor(document.body, { file: own })
// Written in place, where TypeScript refuses a part that the type does not know.
createEditor(document.body, {
  file: {
    name: 'draft.md',
    line: undefined,
    readOnly: false,
    text: async () => '# Draft',
    bytes: async () => new Uint8Array(),
    onLine: () => nothing,
    onChange: () => nothing,
    onBytesChange: () => nothing,
    edited: () => {},
    takeNotes: () => ({ selected() {}, moved() {}, pressed() {}, ...nothing }),
  },
})
const { takeNotes: _, bytes: __, onBytesChange: ___, ...least } = own
const file: EditorFile = least
createEditor(document.body, { file })
