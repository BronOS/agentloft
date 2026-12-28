// An author's page with the editor and an extension of its own, type-checked against a release alone (releases.test.ts).

import { createEditor, highlight, language, view as cm, type Editor } from '/sdk/1/editor.js'
import { view } from '/sdk/1/view.js'

await view.ready
const loud = language.syntaxHighlighting(language.HighlightStyle.define([{ tag: highlight.tags.heading, fontSize: '1.4em' }]))
const count = cm.ViewPlugin.define(() => ({ update: (u) => u.docChanged && console.log(u.state.doc.length) }))
if (view.file) {
  const editor: Editor = createEditor(document.body, { file: view.file, extensions: [loud, count] })
  await editor.ready
  editor.goToLine(3)
  console.log(editor.view.state.doc.lines)
}
