// A text file in the SDK's editor: it reads the file, hands over what the person types and follows the disk by itself.

import { view } from '/sdk/1/view.js'
import { createEditor, search, view as cm } from '/sdk/1/editor.js'

await view.ready
const find = document.getElementById('find')
// The find bar has its own way out, and covers the corner: the button is there only without it.
const follow = cm.EditorView.updateListener.of((u) => {
  find.hidden = search.searchPanelOpen(u.state)
})
// The caret is never put under the button.
const clear = cm.EditorView.scrollMargins.of(() => ({ right: find.hidden ? 0 : innerWidth - find.getBoundingClientRect().left }))
const editor = createEditor(document.getElementById('text'), { file: view.file, extensions: [follow, clear] })
find.addEventListener('click', () => editor.find())
editor.ready.then(
  () => (find.hidden = search.searchPanelOpen(editor.view.state)),
  // The editor says itself that the file could not be read.
  () => {},
)
