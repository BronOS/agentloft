// An author's page with the editor and an extension of its own, type-checked against a release alone (releases.test.ts).

import { createEditor, highlight, language, notesIn, state, view as cm, type Editor, type NotePlace } from '/sdk/1/editor.js'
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
