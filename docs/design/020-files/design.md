# Design: files

Approved by Oleg on 2026-12-25, with the mock-up (`docs/ux/screens/files.html`). Follows `brief.md`. Reviewed once
against the code, with the findings worked in. The decisions that change earlier ones are ADRs 0055 to 0060.

## What was probed

On the Mac, 2026-12-25, in Playwright's Chromium and WebKit: a page in a plugin's frame (`sandbox="allow-scripts"`) can
hand a picked or dropped `File` to the window over its port, and the window can upload it; the bytes were the same (3
MB). The drop was made by script: a real drag from Finder is checked in the build, first thing.

What the code has already: plugins' fenced files with a revision and a folder watch (`daemon/src/plugins/files.rs`,
`watch.rs`), a kind of pane whose content changes in place under one id (the Browser's page), `terminal.foreground`,
services a plugin collects from others. What it has not: anything that reads git's ignore rules, a terminal's current
folder, links in terminals, a drop of files anywhere, `/d` and `/u` (ADR 0014), a mark for "new" on a tab.

## 1. The parts

| Part | Where | Does |
|---|---|---|
| Opening, who opens what, the bar over a file | core | everything asks it |
| A file's bytes: read, save, conflict | core | for every view alike |
| Upload and download | core | the tree, the bar, terminals |
| The tree | `bundled/agentloft.files` | only the public API |
| The editor and the picture view | `bundled/agentloft.editor` | only the public API, a very small backend |
| The editor as a building block | the SDK, `editor.js` | the bundled editor and any plugin |

## 2. A file is a kind of pane

The layout gains a pane kind `file`: `{ id, path, opener, line, preview, openedBy }`, in a tab or an overlay, and moved
with the layout's own moves (a split, a panel). As with a page, the id stays while its content changes, so the preview
tab is one pane whose path changes; no part of the layout is swapped.

- **Core draws the bar**: path, saved or not, the opener, find, Download, Open with…, Move to a tab. The opener's view
  is below it. So every opener looks the same, and none has to build the conflict.
- **One preview per project**, shared by its windows. A click in the tree changes it; a double click, the first edit, a
  move, or being opened by an agent or a terminal's path keeps a tab. A preview with a conflict is kept too.
- **The daemon refuses to replace a preview that any window has edits in**, and keeps it. Each change of a pane's file
  gives it a new generation number; a view, a read or a save that carries an old one is refused, so nothing meant for
  one file lands in the next.
- **The same file opens once.** Asking again raises its tab, at the new line if one was given.
- Files come back after a restart. A renamed or moved file takes its pane along when agentloft did it. A file that is
  gone says so in its pane, and offers to save it again if its text was changed.
- At most 32 files open per project; past that it says so.

**A command is an ordinary terminal**, not a file pane: `nvim src/a.sh` in a tab or an overlay, titled by the file,
closing when it ends. In the mock-up it had the same bar on top; here its tab's menu has Open with…, since a terminal
has no bar today and every line of height counts there. A second open of the file raises the terminal that already runs
for it, and starts its command again if that had ended with its tab still there. It counts as any tab does for closing
by itself (Settings › General). Text typed in a pane is saved before a command takes its place; while it cannot be, the
pane stays. At most 32 tabs per project, stopped ones too; a file that has its tab always opens in it.

## 3. Who opens a file

**A plugin declares** (manifest, `contributes.openers`):

```json
{ "id": "pdf", "title": "PDF viewer", "view": "viewer", "files": [".pdf"], "place": "tab", "write": false }
```

`files` holds endings (`.pdf`, `.d.ts`) and whole names (`Dockerfile`), compared without case. `"*"` is for a general
editor: it is offered for every text file and never takes a type. The view has the host `file` (new beside `tab`,
`overlay` and the others).

**One ordered list** in the store, `file_rules (seq, type, opener, place, by)`; `by` is an install, an update or
the person:
- For a file, the most specific type with a usable rule counts (`.d.ts` before `.ts`), then its latest rule. This is so
  among installs and the person's choices; what came in with an update counts after all of them.
- An install adds its types on top. The approval lists them, "Opens .sh files, instead of nvim", with a tick that can be
  taken off: then nothing is added, and the plugin is only offered under Open with…. `aloft plugin` asks the same as a
  question of its own, or takes `--no-file-types`. The line names who has the files in each project, and a choice of the
  person's also when its plugin is off now.
- **An update never takes a file from anybody.** A type it newly declares counts only for a file that no other usable
  rule names, by a type of any length: `.d.ts` from an update does not open `a.d.ts` while somebody has `.ts`, by an
  install or by the person's choice. Of two types from updates the earlier one keeps the file. They do go before the
  general `"*"`. Installing the plugin anew, or the person's choice, makes the type count like any other. The plugin's
  page names the types updates brought.
- The person's choice for a type goes on top. There is one per type; a new one replaces it. Open with… offers it for a
  type whose every file the chosen opener shows: one that names only `.d.ts` is never the choice for `.ts`.
- A rule counts only while its opener is usable: installed, on in this project, not failed or revoked (one
  stopped because nobody used it counts). Uninstalling deletes a plugin's
  rules; the person's own choice of it stays, passed over, until its data is deleted too. In both cases the next one
  below is in force, with nothing to restore.
- No rule: the global default, its opener and its place.

This is a pure function of the list and what is on, tested as a property against a plain model.

**What opens when it is not text and nobody claims it:** core's own card with name and size, and the system's app or
Download.

**The person's commands** are kept as argv, split when typed, `{file}` a word of its own, never a shell. The path is
absolute, so a file named `-x` is no option. They run in the project folder. The program is a name or a whole path,
never one inside the project: what lies there is not the person's choice. One command serves every project, so this is
asked each time it starts, of the project it starts in, also when a link leads there or the person's PATH does. And for
these terminals the relative folders in the person's PATH (`node_modules/.bin`, `.`) are left out; every other terminal
has the PATH as it is. Defining one widens nothing (ADR 0023): a window can start any command already. It is the
person's alone, in Settings › Files or Open with…; no plugin, agent or guest reaches either. A command chosen for every
other file opens only text.

**The system's app** runs on the person's computer, so it is offered only in the desktop app on the daemon's own
machine: the daemon takes it as an answer only for a window signed in by one of the app's tickets, and elsewhere the
next rule counts. The app's main process does it on a click, after asking the daemon for the real path (`files.locate`,
which no window may call), and looks at the file itself. It refuses what opening would run or install, by its ending,
its execute bit and its first bytes: an app, a `.command`, a script, a `.desktop` file, a disk image, an installer, an
alias or a link, and a file that names an app of its own to be opened with. Reveal in Finder is there for those.

## 4. Who may open

`files.open { project, path, line?, place?, keep?, pane? }` (another opener is `files.openWith`; `pane` is the window's way
to bring back a file it has typed text for, whatever opens its kind now):

| Who | May |
|---|---|
| The person, `aloft` in their shell | all of it |
| The person, `aloft` typed in an agentloft terminal | path and line. In front, with the keys, while that terminal has them; else as an agent's |
| An agent in its project | path and line: by the rules, but never the system's app. In the background, tab marked new |
| A plugin with the right `files.open` | path and line, one file for one click; with the two limits below |
| An isolated agent, a guest or their agents | no; what a guest sees is below |

- **What a guest sees.** Of a file in a pane, to a guest of every tab: that one is open, never its name or content. Of a file
  opened in a terminal program: nothing, whatever the guest was invited to (the owner's decision, 2026-12-27). Its terminal
  is left out as a panel's is, for its whole life: no tab, no place in the layout, no event, and it cannot be watched. The
  Share dialog does not offer it; an invitation that names it is taken and shows nothing. A plugin acting for a guest is
  not told of it. A shell in which the person starts the same program by hand is a shell, and is seen as one.
- **A plugin gains nothing by it.** Its call never lands in a view of its own, unless its file right covers that path
  anyway: else a click in its page would hand it `.env`. And it never starts the person's command or the system's app,
  unless it may open terminals: else it could write a file and have it run. The next opener below is taken.
  - **A followed link is looser in one point** (`files.follow`, ADR 0079; Oleg decided it on 2026-12-30): whatever its file
    right, a plugin's own opener takes a file that its page links to only when the manifest names that kind by an ending or a
    whole name, one file for one click. Never by `*`, so `.env` stays out of reach, and never a file that can make something run
    (`.envrc`, `.git`, `.claude`). The command and the system's app stay as above.
  - With `split` a file that is not open yet goes beside the page in a tab that stays, by the rules of `layout.move`. One that is
    open comes up where it is. From an overlay or a panel, in a full split, and for a terminal it is a tab.
- `aloft file open <path>[:line]`, and a short core skill that tells agents to use it when the person should see a file.
- **Decision: what the person types in their own shell is their own act.** `aloft file open` typed at the prompt of a
  shell in agentloft brings the file in front and gives it the keys, over the shell it was typed in. Behind it, the
  person would have to look for what they just asked for.
  - **Who typed it, the daemon says**, not `aloft`: the terminal was opened as a shell, no agent is known in it, and the
    program in front there is `aloft` itself. A program run in the shell (a script, an agent started by hand) stays in
    front of what it starts, so its files open as an agent's.
  - **Where it comes up, each window decides**: only the one where that very terminal has the keys at that moment. A person
    who has gone on to another tab, a dialog or another window finds the file in the background, marked new. The keys
    are never taken from another terminal than the one the command was typed in.
  - The same for a shell in a panel or an overlay. An overlay steps aside for the file, and its shell runs on; a file
    that is itself in an overlay comes over the shell's.
  - It gives no more rights: the call is still held to an agent's limits, since a program could fake being in front.
- **A path in a terminal**: over the text, the window asks the daemon which candidates exist (`terminal.paths`). A
  relative one is looked for in the folder of the program in front, read from the system as `terminal.foreground` does,
  then in the project folder. Only what is there gets a line under it. A click opens it at its line; in a program that
  takes the mouse itself, Cmd+click (Ctrl+click on Linux). A folder is not a link yet.
- **Outside the project** it is the Browser's rule and the same list of folders (ADR 0043): asked once, only the person
  says yes, the same folders refused. The Browser's list becomes core's, `folders.*`. What was allowed
  before was allowed for showing, and stays so: changing a file there asks once more, in its own words.

## 5. A file's bytes: one way in, one way out

**A view gets its one file, from core, with no permission.** Not its folder, nor the project: a PDF viewer needs no
right at all, and its approval says "Reads the files you open with it", or "Reads and changes" with `write`. In the
page:

```ts
view.file.name; view.file.line; view.file.readOnly
await view.file.text()                    // or .bytes()
view.file.onChange((text) => …)           // it changed on disk, or the person took the version there
view.file.onBytesChange(() => …)          // for a page of bytes: they are others on disk, read them again
view.file.edited(text)                    // the person typed; core keeps it and saves it
```

**The window saves, not the page, and typed text outlives both.** A page is thrown away at any lost connection, and when
more than six are hidden. So the page hands its text over right after each edit (100 ms), and the window keeps it with
the revision it was read at, per file. A page that comes back gets it again. The window saves 1 s after the last edit,
on leaving and on Cmd+S. What is not saved yet, or waits in a conflict, is also kept as a draft in the window's own
storage (IndexedDB), since a browser does not let a closing window wait: the next window that opens the file offers it.
In the app, main first gives each window up to 2 s to save, at close, quit and restart. A page that then still has the
only copy of a text (no room for the draft either) says so, and main asks the person before the window goes, also for a
window on another computer's daemon. Removing a daemon from the app deletes its drafts too, so there every text that is
not saved is asked about, and the question itself says that drafts go. Before they do, its windows are hidden and asked
once more: what was typed while the person answered for another window is in no other question.

From the moment a person closes a file until it is gone, its page takes no keys: what is typed in that moment would be
neither saved nor asked about. When the file stays after all, the page has them back. A close names how often the file was
opened in its pane (`opens`), as the person saw it: opened again before the close gets to the daemon, by them, by an agent or in
another window, the pane stays, and the close is refused. Opened after it, the file has a new pane.

**The daemon writes** only when the file still has that revision, which for text covers its bytes. The new text goes
into a temporary file beside it, and the two change places in one step of the system; what came out is compared once
more, and goes back if somebody had written to it in that moment. For that moment the refused text is under the name. If
somebody writes to it there or takes it away, there are two texts of others: the later one has the name, the other stays
beside it as `.al-<hex>.tmp`, and the answer says so (`kept`, a conflict that names it). If the disk itself fails just
then, the refused text can stay under the name, and the answer is `kept` too.

What a save can still lose: what a program writes later to a file it holds open and the save took away; and, on a disk
that cannot exchange two files (FAT, exFAT, HFS+, some network folders), a write between a compare and the rename after
it. The temporary file's name is kept in the store until it is gone, so the next start removes what a crash left, unless
somebody else's text is in it: that file stays, and only the daemon's log names it.

The mode, access list and extended attributes are kept as they are, a link is followed to its file. v1's rules stay:
line ends and the byte order mark as they were (in a file that mixes line ends each line has the one the text gives it;
when somebody else makes them all of one kind over a person's change of line ends alone, that is a conflict, though the
file then keeps its own); read-only for text that is not UTF-8, for a file with several hard links and one that may not
be written, also because it belongs to another user. When that changes, the file's page is opened anew, unless text in
it is not saved. A file that is gone is made again only by a save that says so, with the mode it last had if a window
had read it since the daemon started; else, and for its access list, as any new file in that folder.

**A change on disk** comes by watching the folder of each open file a window has read (on Linux also those above it, up to
the project's: only that way it tells when one of them is moved or thrown away), and is told at most twice a second; a save tells of itself, with its number, so a window knows its own. Nothing typed since: the view gets the new text.
The same text: nothing. Both changed: a conflict. The bar shows it, Compare shows the two versions with the lines that
differ, and nothing is saved until the person chooses. Keep mine writes over the version that was shown, not over a
newer one. v1 also merged edits in different places by itself; that is left for later, since it changes text without
asking.

**Limits:** edited up to 5 MB, shown as text up to 16 MB (the end is cut and the bar says so), 64 MB for any other view.

**Files that run something** (`.git`, `.claude`, `.vscode` and the rest of the plugins' deny list) are read-only in a
view that is not bundled: a page could write what the person did not type. The bar offers the editor.

## 6. The editor

**`/sdk/1/editor.js`** is CodeMirror 6 with our colours, keys, search and go to line:

```ts
const editor = createEditor(element, { file: view.file, extensions: [] })
```

- It loads and saves through `view.file`. A plugin that wants the look of Obsidian adds CodeMirror extensions, which can
  draw a line's marks only while the cursor is on it. For those, `editor.js` also gives out CodeMirror's own modules.
- So **CodeMirror 6 becomes part of the plugin API**: it is what makes such a view possible, and an own wrapper would
  hold every author back. The SDK's major 1 stays on CodeMirror 6; its parts are frozen by CodeMirror's promise, not by
  our additions test, which covers only `createEditor`.
- Languages are files of their own, loaded when a file needs one: JS and TS, JSON, HTML, CSS, Markdown, Python, Rust,
  Go, PHP, SQL, YAML, TOML, shell, Dockerfile. v1 loaded all at each open (1 MB).

**The bundled editor plugin** is then two small pages: the editor (`"*"`) and pictures. Its backend does nothing yet: a
plugin must have one, and languages will need it.

**For later, nothing here in the way:** a language or Git plugin provides a service and the editor plugin collects it
(services exist, between backends: ADR 0024). Errors, go to definition and changed lines come over it, and no core part
changes.

## 7. The tree

The left panel starts 260 px wide beside its strip (28% of a window narrower than about 1,090 px), so that an agent's
page has room at the right from about 1,450 px on; a width the person sets is kept (the owner, 2026-12-27).

A project plugin with a backend, in the left panel. It uses `ctx.files`, which gains what it needs:
- `list` says for each entry whether git ignores it. The daemon reads the ignore files itself (the `ignore` crate); it
  never runs `git`, whose settings in a project's folder can start programs. A file that is ignored but tracked is
  dimmed too.
- `search(words, limit)` over the project: 200 results, `.git` never, ignored folders only when they are shown.
  Only the ignore files inside the project count: not a global one, not one of a repository around it.
- `makeFolder`, and `trash`, which core confirms with the person. On a Linux server the trash is the desktop standard's
  folder, which works without a desktop. It takes a click, and one click is one question or one file, however many
  messages the page posts for it; one question at a time in a window, for 5 minutes. What goes is what the dialog named:
  the daemon looks again after the yes, at the plugin's right and at the file itself. A disk without a Trash refuses, and
  nothing is copied to another disk.
- `open` and `openWith` (section 4), `reveal`, and transfers (section 8). The window opens the file, not the plugin: one
  for one click, and past that it asks. The plugin hears nothing of the file or of what opened it. The second half of
  a double click opens the same file, and so uses up no click: a browser may tell of fewer presses than there were.
  A press in a page just as the window moves the keys from it to an opened file is that page's still, and the keys go
  back to it: for half a second, once, with the page's and the browser's word of the press and the pointer over the page. What the
  page sends by itself is no press: the browser may speak of a key typed in the file. So it is while
  the file's own page is not drawn yet and its pane has the keys in its place. A page that has them again by itself is not
  given them once more: the row that was pressed would lose them. All of it ends as soon as the person presses or types in
  the window itself, or the window gives the keys to a terminal or anything else of its own.
- `rename`: an open pane goes along, and so does what is typed in it. A tab with a file of the new name open refuses it
  (that file is gone from the disk, or the rename would be over it), so two tabs never have one file. A command's
  terminal keeps the path it was started with.

It lists a folder when it is opened, 1,000 entries at first with "Show more", and watches the folders that are open, 128
at most; past that a folder is read again when it is opened. Only the rows in sight are drawn. It remembers per project
which folders are open.

**On from the start:** today a bundled plugin waits for an approval and is off in a project added later. These two come
approved with agentloft itself, on in every project, and can be turned off like any other. Nothing else does.

## 8. Upload and download

ADR 0014's routes, with v1's rules (`docs/v1-invariants.md`, section 6) carried over. They also carry the bytes of
section 5, so there is one way for file bytes.

- **A token** is made over the signed-in socket: random, for one path and one direction, dead with its connection, in no
  log. One for reading works once, within 60 s; one for an upload lives while its pieces come, 60 s apart at most.
- **Download** streams. A folder is a `.zip`: 2 GB and 20,000 files at most, without `.git`; links are left out. What is
  typed there is saved first, also when a link leads to the file, and where it cannot be nothing is downloaded and the
  window says why. A file that gets shorter before it is in the `.zip` breaks the download off, in words. In the
  desktop app both kinds of session refuse every download today; each gets one exception, for such an address after a
  recent click, to the system's save dialog, with v1's limits on size, rate and names for a daemon elsewhere.
- **Upload** goes in pieces to a temporary file beside its target and is put in place at the end, never over a file
  unless the person said Replace. Then only they can read the new text until it is in its place, with the group and mode
  of the old one, and as in a save the two change places in one step: a text somebody else wrote meanwhile keeps the
  name, or a name beside it. 2 GB a file, 2,000 files at once, 1 GB of disk kept free; 100 files dropped on a terminal,
  where each is a path that is typed. What was left by a crash is removed at the next start, but for somebody else's
  text, as for a save. A cancel leaves nothing. Names are checked; `.git` is refused.
- **A picture for an open file** (`files.addPicture`, ADR 0079) comes whole, 20 MiB at most, and goes by the same way into `images/`
  beside the file, never over another.
- The tree's page hands files over with `view.upload(files, { folder })`. Core asks about taken names, runs it, and
  tells the page how far it is. From half a second on there is a line with Cancel, also while the files are still
  counted. It needs the plugin's right to write in the project.
- **A drop on the tree** goes into the folder under the pointer: a file's row means the folder it is in, the empty space
  the project's own. The row that takes it is marked, a closed folder opens after 0.7 s, and Esc or leaving takes the
  mark away. Files dropped anywhere else in the page or the window go nowhere, and on no page of a plugin does the
  browser open them in its place.
- **The window takes the drop, not the page.** A page says with `view.takeDrops({ over, left, dropped })` that it takes
  some. When files are held over it, the window lays a clear cover over its frame, asks the page which folder is at the
  point under the pointer, and gets the drop itself. So what goes into the project is what the person let go of, never
  what a page says; and a folder can be read, which Chromium does not allow a page in a sandboxed frame.
- **When:** elsewhere, and in any web browser. In the desktop app on the daemon's own computer a drop is a copy, and
  Reveal in Finder (Show in file manager) is there instead.
- **A copy** is an upload whose bytes the daemon reads itself, from where the dropped files are: `files.copy` looks at
  them and asks about taken names, `files.startCopy` copies. The names, the limits, the temporary files, a cancel and
  what is left after a crash are an upload's. Links are not followed: they are left out, and the person is told how
  many. A file is copied whole, as it is when its turn comes, also when it was saved anew since the drop; one that
  changes under the copy is read anew, and after three times left out. Never a part of one, and so never one over a good
  file. A copy keeps its source's permissions and is never more open than that; over a file that the person said Replace
  of it has that file's, as a save and an upload do. When that file is another one by then, the copy gets a name beside
  it, and its source's permissions again. On a Mac it keeps its tags and the mark that it came from the internet;
  without that mark there is no copy. Folders with no file in them are not made.
- **What a copy may read** is what was dropped, wherever that is, but for agentloft's own data. The path never comes
  from a page: the window has the `File` of the drop itself, and the app's preload asks the system where that file is. A
  `File` that a script made is on no disk and has no path. The daemon takes `files.copy` only from a window of the
  desktop app on its own computer: from no browser, no window elsewhere, no agent, no plugin and no guest.

**A drop on a terminal** types the paths, quoted, without Enter. In the desktop app here: the file's own path, at once.
Elsewhere the files go up first, to a private folder of the daemon's in the system's temporary folder, kept seven days:
not in the project, where git would see them. All of them stay or none: a drop that is cancelled, cut off or not
wanted any more leaves nothing. The paths are typed if the person is still at that terminal and has typed
nothing since, and, for an agent, only while it waits for input: typed into a busy one they could answer its question.
Otherwise a button "Paste the path" waits. The daemon checks and types in one step. Not for guests.

## 9. Tests

- Properties against a model: who opens a file (install, update, choice, uninstall, off in a project, in any order); a
  save (an outside write between any two steps is never lost silently).
- Typed text survives: a lost connection, a restarted daemon, seven hidden files, a closed window, a rename while
  typing, and two windows where one types and the other clicks the next file.
- The fence's property test covers `files.open`, `view.file`, uploads and `terminal.paths`; a view reaches no file but
  its own, even after its pane moved on to another.
- The grant matrix and `every_widening_method_needs_an_approval_from_a_window` take the new methods in. No token in any
  log (`no_secret_anywhere`).
- An update never takes a type, end to end; a test plugin in `plugins/` declares openers, with and without `write`.
- A copy: links, `.git`, a taken name, a file that changed, a cancel, a crash, and who may ask.
- Transfers: v1's refusals; a cut connection at each step leaves no file and no temporary one.
- End to end in Chromium and WebKit: the mock-up's walk as a goal (31), and a second one (32) with a daemon elsewhere.
- On the Mac by hand: a drag from Finder to the tree and to a terminal, the system's app, Reveal, the Trash, saving a
  download in the app. On Linux: Show in file manager.

## 10. Order of work

Each part can be tried when it is done.

1. The file pane, `files.open`, the byte routes with their tokens, `aloft file open`, core's card for what is not text.
2. Openers in the manifest, `editor.js`, the editor plugin, saving, drafts, conflicts.
3. The rules, the approval's line, Open with…, Settings › Files, commands, the system's app.
4. The tree, and the two plugins on from the start.
5. Paths in terminals, the folders outside the project, the skill for agents.
6. Upload and download, the tree's drops, drops on terminals.
7. The plugin guide, the goals end to end, then Oleg's try-out.

After it the Markdown plugin, the first one built on this. If `view.file` or `editor.js` is wrong anywhere, it shows
there, so **the plugin API stays unfrozen until then**.

## Not now

Merging by itself; pasting a picture from the clipboard elsewhere; folders and web addresses as links in terminals;
several chosen files in the tree; a picture's or a PDF's download in parts; sharing a file with a guest.

## ADRs this needs

1. Core opens files: the file pane, openers, the latest wins (0055; adds to 0025 and 0030).
2. A view gets its one file from core, and the window saves (0056; adds to 0028).
3. CodeMirror 6 is the SDK's editor (0057; adds to 0025, 0029).
4. Transfers as built, and files dropped on a terminal (0058; completes 0014).
5. Two bundled plugins come approved and on (0059; changes 0030).
6. Allowed folders are core's, not the Browser's (0060; changes 0043).
