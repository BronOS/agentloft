# Design: the Markdown plugin

Status: talked through with Oleg on 2026-12-30, part by part, and the look approved by him the same day as the clickable
mock-up `docs/ux/screens/markdown.html`. Core's part is in 0.12.0 (ADR 0079); the plugin is `BronOS/agentloft-markdown`, v1.0.0. The plans:
`docs/plans/completed/20261230-markdown-core.md` first, then the plugin's in its own repository.
The properties at the top have a mock-up of their own, `docs/ux/screens/markdown-properties.html`, approved on 2026-12-31: rows of a name and a
value, the type guessed from how the value is written, the file as the only store. Folding them is remembered for all files.

A `.md` file opens as a document that is read and typed in at once, as in Obsidian's live preview. For the plans, ADRs,
READMEs and agents' texts in a project, one file at a time. A knowledge base (wiki links, backlinks, search) may follow;
nothing here is built for it yet.

## Decided by Oleg

- Live preview is what a file opens in.
- A plain click opens a link.
- In a table, the smallest change in the file, not lined-up columns.
- Pictures and links relative to the file are core's, not the Files plugin's and not a right of this plugin.
- A way to see the original Markdown.
- **No extensions at all**: "Running 3rd party code in our plugin is dangerous." No other plugin draws or changes
  anything in a document. More languages for code blocks go into the SDK's editor.
- ⌘B is bold while typing in a document: "one of the most useful combination when you are working on document".
- Mermaid diagrams come in 1.1, built in.
- A link from one document to another opens in this plugin, with no right to the project's files: a plugin's own opener may take a file its
  page's link names, one for one click, when its manifest names that kind (`.md`), never by `*` and never `.envrc`, `.git` and the like. This
  loosens design 020, "A plugin gains nothing by it".

## The plugin

`../agentloft-markdown` (`bronos.markdown`), a repository of its own, not shipped with the app. An opener with
`write` for `.md` and `.markdown`, and no other right. The page is the SDK's `createEditor` with our extensions; loading,
saving, conflicts, undo and notes for an agent stay the editor's and core's. The backend does nothing.

**The text in the editor is always the file.** The plugin changes only how it is drawn, so a fault in the drawing cannot
damage a file.

### Modes

One editor, drawn in three ways; caret, scroll, undo and unsaved text stay. A switch at the top right of the document.

| Mode | Shows |
|---|---|
| Live (the default) | drawn; the marks show where the caret is |
| Source | the Markdown itself, with colours and line numbers |
| Reading | drawn, no marks, no typing |

⌘E goes to Source and back. A file keeps its mode while its tab is open. A very large file opens in Source and says why,
with a button for Live.

### Live

- Marks show when the caret or the selection touches them: by the line for headings and lists, by the piece for bold,
  links and code.
- **A mark at the start of a line hangs in the left margin** (`##`, `-`, `1.`, `- [ ]`), so the words never move when it
  comes. It has the size and weight of its text, in a quieter colour. On the caret's line `- [ ]` stands in place of the
  box, and a click on it ticks it too. Marks inside a sentence are small, since they do move the words.
- Nothing is drawn anew while the mouse button is held.
- Only what is on the screen is styled. Goal: no delay one can see while typing in a file of 10,000 lines.
- A reading width, centred, no line numbers.
- Drawn: headings, bold, italic, strikethrough, code, quotes, lists, rules, checkboxes to click, tables, code blocks with
  colours and Copy, links, pictures, callouts (`> [!NOTE]`), the properties at the top (`---`). Folding by heading, and
  an outline.
- When one block cannot be drawn it shows as source, and the rest goes on.

### Tables

- A cell is edited where it is, in a small editor of its own; what is typed goes into the file's text at that cell, so
  undo and saving are the document's. Only that cell's characters change.
- Tab and Shift+Tab between cells, Tab in the last one adds a row, Enter goes to the cell below. `+` at the right and
  bottom edges; a handle on a row and a column to move, insert, delete, align. "Line up the table" in its menu.
- `|` is written as `\|`, a line break as `<br>`.
- When the file changes meanwhile the person stays in the cell if it is still there. A table that is not whole stays text.

**The risk** was focus, undo, arrows in and out, and Safari, so a trial came first (2026-12-30, `../agentloft-markdown/trial/`,
code to throw away). It works, in Chromium and in WebKit, on a bare page and in a window of the installed 0.11.0. Oleg said
yes to it the same day, so cells are edited in place. What it taught:

- The cell has a CodeMirror of its own that holds just the file's characters of that cell; each change goes into the
  document there. It keeps no history: undo is the document's, and moves the caret to the cell it changes.
- `\|` and `<br>` are drawn as `|` and a new line in the cell too, so its text is the file's, character by character.
- A table's lines are out of reach of the text's caret: arrows, Backspace and Delete beside it enter a cell.
- What somebody else writes right beside the cell's text is not the cell's; what is undone there is.
- WebKit moves the caret to the start when the cell's element is moved (a row came above): it is put back.
- A change on disk in several places at once can span the cell: the caret then goes to the text. To be made better.
- A key in a cell takes one frame (17 ms, the worst 36) in a file of 10,000 lines and 200 tables.
- ⌘I reaches the page, ⌘B does not: core's rule below is needed.

### Adding and formatting

- `/` on an empty line: headings, list, checklist, table, code block, quote, callout, picture, rule. Typing filters, Escape
  leaves the `/`.
- A header row (`| Name | Status |`) and Enter makes the table. Cells pasted from a sheet or a page become a table.
- An address pasted over words makes a link. A pasted picture is saved in `images/` beside the file.
- Enter goes on with a list and ends it on an empty item.
- `*`, `_` and a backtick wrap what is selected. A small bar over a selection: bold, italic, strikethrough, code, link. In
  an overlay it stays clear of core's Notes button.
- ⌘B bold, ⌘I italic, ⌘K link, ⌘F find.

### Links and pictures

- A file opens in what the person chose for its kind, a web address in the Browser, `#heading` scrolls. ⌘-click opens in
  a split. A link to no file looks different, and a click offers to make the file.
- A picture from the web is a box with its words and address; a click opens it in the Browser. A plugin's page cannot
  reach the web, and loading one would tell its server that the document was opened.

## Core's part

It comes first, and in a release before the plugin's. It knows nothing of Markdown: any opener may use these. The rules are
ADR 0079, the limits and refusals the plugin guide.

| On `view.file` | Does |
|---|---|
| `picture(path)` | the bytes of a picture near the file |
| `hasFiles(paths)` | which of these files are there, so a link to none can look different; "not allowed" is a no |
| `openLink(path, { line, split })` | after the person's click (in doubt agentloft asks them): opens another file, or offers to make it; a web address opens in agentloft's Browser |
| `savePicture(bytes, name)` | saves a picture into `images/` beside the file, a place core picks; for an opener with `write` only |
| `kept`, `keep(value)` | a small value for the next page of the pane (the mode), since a page has no storage |
| `onBold(handler)` | the key for bold |

- `openLink` takes no `#heading`: the plugin takes it off, and scrolls to it only in the same file.
- A path is from the file's folder, or from the project's with a `/` in front. The page asks the window; the daemon finds
  it. The page never learns the folder.
- What a path really is, links on the disk followed, must lie in the project or an allowed folder (ADR 0060).
- `picture` answers for kinds of pictures only, so a document cannot read `.env` with it.
- "Not allowed" and "not there" are one answer to the page.
- A guest has none of them.

**No line numbers**: `createEditor(…, { lineNumbers: false })`.

**Notes in a drawn block**: its marks do not show there, so the editor puts the numbers beside the block and gives the places
out (`notesIn`) for the page to mark.

**⌘B**: today the window gives each page the app's keys, and the page hands them over before its own code sees them.
A page of an opener with `write` may keep the key for bold while the caret is in its text; anywhere else on the page, and
in every other page, it is the app's. Only this one key, from a list of core's, never one a plugin names freely. It
matters under the ⌘ scheme only: under the others the left panel is on Ctrl+Shift+B. A key the person gave a command
themselves (ADR 0078) stays that command's. The desktop app's menu shows its keys and does not take them, so nothing
changes there.

## Tests

- Opening a file and changing its mode changes no byte: over many real files, this repository's docs among them.
- A table's edits as plain functions, text in and text out.
- Chromium and WebKit: cells, pasting, links, undo, ⌘B in the text and beside it.
- Core: the calls refuse all that lies outside, through links on the disk too, and a guest.

## Not in 1.0

Mermaid (1.1), wiki links, backlinks, tags, search across notes, formulas, export, comments in the document.
