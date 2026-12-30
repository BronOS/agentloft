# What a document's page needs of core: pictures, links, a pasted picture, no line numbers, ⌘B

External review: sol / high

## Overview

Core's half of the Markdown plugin. The page of an opener can show pictures that lie near its file, open the files it links
to, save a pasted picture beside it, draw the SDK's editor without line numbers, and have ⌘B while its text is typed in. Core
knows nothing of Markdown: any opener may use these. The plugin's own plan is `../agentloft-markdown/docs/plans/20261230-markdown.md`;
it starts when this is built.

**Read first:** `docs/design/023-markdown/design.md`, "Core's part" (it wins where they differ, but for the two points below),
then ADRs 0056, 0058, 0060 and 0078.

**What the design left out, settled here:**
- A link to no file looks different, so the page must be able to ask: `hasFiles(paths)` answers yes or no for each. "Not
  allowed" is a no.
- Core, not the page, says that a pasted picture goes into `images/` beside the file. The page gives bytes and a wish for a name.
- A file keeps its mode while its tab is open, but a page is loaded anew at each reconnect and has no storage: the window keeps a small value
  for it (`kept`, `keep`).
- `openUrl` goes to the system's browser, and the design says agentloft's Browser: `openLink` takes web addresses too.
- Notes for an agent can be written in a drawn table, but neither their marks nor their numbers show there: the editor gives both out.

## Context (from discovery)

- `files.read` (`daemon/src/handlers/files.rs:715`): `spot()` places the pane's file in the project or an allowed folder,
  `files::look` reads it through the fence, `transfers.offer` gives a token for `GET /d/<token>` (`transfers/read.rs`, `Reading`).
- `files/allowed.rs`: `spot`, `named` (a link on the disk that leads out means the file it leads to), `asks`.
- The page's side: `sdk/view/src/file.ts` (`fileSide`), `types.ts` (`OpenFile`), `channel.ts`. The window's side:
  `client/src/plugins/pageFile.ts`, `channel.ts`, `ViewFrame.tsx`; `usePageFile` in `client/src/files/OwnersFile.tsx` makes the `PageFile`.
- **`files.open` with `by` does not fit**: it needs the plugin's right `files.open`, never opens the plugin's own view without a right to the
  project's files, and refuses allowed folders (`ByPlugin`, `daemon/src/handlers/files.rs:157`; design 020, "A plugin gains nothing by it").
- **`files.upload` does not fit**: with `view` the plugin needs the right to write in the project; without it only `.git` is kept out, so
  `.envrc` or `.vscode/` could be made (`handlers/uploads.rs` `writes`, `transfers/upload.rs` `clean`, `may_go`). A taken name asks Replace.
- `RelPath::parse` refuses every `..` (`daemon/src/plugins/fence.rs`). `FileUse` lets in every owner, the local shell too; `windows_only` does not.
- One act of the person's for one thing: `acts.take` in the window, today for uploads and the file picker only.
- Keys: `client/src/plugins/frameKeys.ts` (`pageKeys`), `keysOf` in `ViewHost.tsx`; the page hands over an app's chord before its
  own code sees it (`sdk/view/src/channel.ts`, `onKeyDown`). The left panel is `Meta+KeyB` under the ⌘ scheme (`sdk/src/commands.ts:142`).
- `createEditor` (`sdk/editor/src/api.ts:78`) always has `lineNumbers()` and `highlightActiveLineGutter()`; `options.extensions` go first.

## Development Approach

- **Testing approach**: regular; in tasks 1 to 3 the refusals' tests come first.
- A worktree, branch `markdown-core`; a commit or more per task, no push. Other Claudes work in the main checkout.
- **Every task includes tests**, of what works and what is refused, green before the next task.
- After a protocol change `cargo run -p agentloft-protocol --bin gen`; after a plugin API change `pnpm -C sdk api` and
  `pnpm -C sdk release 1.0.0-dev`. Commit what they write. A new method needs its row in the sample tables of
  `daemon/src/router.rs` and `daemon/tests/agent_grant.rs`.
- Only related tests in each task; the full suites once, in task 5. Heavy runs one at a time under `guard --heavy`.
- Never touch the installed app's daemon (port 7433) or its data. Tests from an agentloft tab: `env -u AGENTLOFT_TOKEN`.
- Keep this file in step: new work ➕, a blocker ⚠️.

## Technical Details

**On `view.file`** (all reject with `notFound` for "not there", "outside" and "not allowed" alike):

```ts
/** A picture near the file. `path`: from the file's folder, or from the project's with a `/` in front. */
picture(path: string, options?: CallOptions): Promise<Blob>
/** Which of these files are there: at most 200 paths. */
hasFiles(paths: readonly string[], options?: CallOptions): Promise<boolean[]>
/** Right after the person's click: a file, or a web address, which opens in the Browser. Not there: core offers to make it. */
openLink(path: string, options?: { line?: number; split?: boolean }): Promise<void>
/** Right after the person's paste or drop; needs `write`. Resolves to its path from the file's folder. */
savePicture(bytes: Uint8Array, name: string): Promise<string>
/** The person pressed the key for bold where the app has it too. True: the page used it; else the app gets it. */
onBold(handler: () => boolean): Registration
/** What an earlier page of this very pane kept, while its tab lives in this window; at most 1 KiB as JSON. */
readonly kept: Json | undefined
keep(value: Json): void
```

**Daemon.** Methods for a window of the owner alone (`FileUse` and `windows_only`), whose target is the pane, with its `generation`. What a page
may do comes from the pane's opener, never from a right in the manifest:
- `files.beside { file, generation, paths }` → for each path: there, or not. The page gets no more.
- `files.picture { file, generation, path }` → `{ token, length, type }`, the token as in `files.read`.
- `files.follow { file, generation, path, line?, split? }` → the file opened, or that it is not there and whether it can be made.
- `files.make { file, generation, path, makes }` → an empty file, made only when nothing has its name, and only at `makes`: the path the person
  said yes to, as `files.follow` gave it.
- `files.addPicture { file, generation, name, size }` → a token for the bytes; the name it got comes with their answer.
- One function finds a path from a pane's file: joined as text with the file's folder (`/` in front: the project's), `..` taken away as text, a
  path that climbs out of the project (or of the file's allowed folder) refused; then the disk's links are followed and the end must lie in the project or an allowed folder,
  with never a question. Regular files only.
- A picture: PNG, JPEG, GIF, WebP, AVIF by their first bytes, SVG by the real file's ending `.svg`; at most 20 MiB. What a link on
  the disk leads to is what counts, so `x.png` that leads to `.env` is refused.
- Making and adding need an opener with `write` (`openers::writes`) and a file in the project. For a plugin that is not agentloft's own the names that
  can make something run are refused (`foreign`, `denied_name`).

**Who opens a followed link** (the owner said yes on 2026-12-30 to loosening design 020 so far): what the person chose for the file's kind, but the person's command and
the system's app only for a plugin that may open terminals, as today. The plugin's own opener only for a kind its manifest names by its ending or
whole name (`.md`), never by `*`, and never for a name that can make something run.

**A file a plugin keeps itself** (ADR 0070) has no folder: all four are refused there.

## Implementation Steps

### Task 1: The daemon finds files and pictures near an open file [model: opus]

**Files:**
- Create: `docs/decisions/0079-a-page-reaches-what-lies-beside-its-file.md`, `daemon/src/files/beside.rs`, `daemon/tests/files_beside.rs`
- Modify: `protocol/src/methods/{files,mod}.rs`, `daemon/src/files/mod.rs`, `daemon/src/handlers/files.rs`,
  `daemon/src/transfers/read.rs`, `daemon/src/router.rs`, `daemon/tests/agent_grant.rs`, generated files

- [x] tests of the refusals first: `../` out of the project, `link/../x`, an absolute path on the disk, a link on the disk that leads out,
      `x.png` that leads to `.env`, a text named `.png`, a folder, a picture over 20 MiB, an older `generation`, a file a plugin keeps
      itself, a guest, an agent, the local shell, a plugin's backend; "not there" and "not allowed" answer the same
- [x] the ADR: what a page may reach, why from its opener and not from a right; what it can learn (which names exist, near 200 at a time)
      and that a plugin with a right to the net could pass that on; `images/` is core's; ⌘B; the alternatives
- [x] the one function that finds a path, in `files/beside.rs`, blocking work on the disk's thread as the others
- [x] `files.beside`, with a limit of calls per pane, and `files.picture`
- [x] tests of what works: beside, `../`, from the project's folder, in an allowed folder, a name with spaces and accents
- [x] a property test: nothing resolves outside the project and the allowed folders
- [x] `cargo test` for the daemon's files and the router, clippy, fmt; green before task 2

### Task 2: The daemon follows a link, makes a file and takes a picture [model: opus]

**Files:**
- Modify: `protocol/src/methods/{files,mod}.rs`, `daemon/src/files/beside.rs`, `daemon/src/handlers/{files,uploads}.rs`,
  `daemon/src/transfers/{upload,write}.rs`, `daemon/src/router.rs`, `daemon/tests/{files_beside,agent_grant}.rs`,
  `docs/design/020-files/design.md`, generated files

- [x] the ADR and design 020 say the owner's decision: a plugin's own opener takes a followed link of a kind its manifest names, one file for one click
- [x] tests of the refusals first: `.env` and `*` never land in the plugin's own view; no command and no system app without `terminals.open`;
      making and adding without `write`, outside the project, in `.git`, and each name that can make something run; a name that is taken
- [x] `files.follow`; a file open already comes up where it is, at the line, and is not moved
- [x] `split`: a file not open yet opens in a tab that stays and goes beside this one's by `layout.move`'s rules; from an overlay or a panel, when
      the split is full, or when a terminal opens it, it stays a tab
- [x] `files.make`: made only when nothing is there, also when the name appears meanwhile
- [x] `files.addPicture`: the bytes must be a picture (SVG is not taken), at most 20 MiB, into `images/` beside the file, with the ending of
      what they are; a taken name becomes `name (2).png`; cut off or cancelled leaves nothing
- [x] tests of what works; suites green before task 3

### Task 3: The page's side of it [model: opus]

**Files:**
- Create: `client/src/files/beside.ts`, `client/src/files/beside.test.ts`, `client/src/files/MakeFile.tsx`, `client/e2e/files-beside.spec.ts`
- Modify: `sdk/view/src/{file,types,channel}.ts`, `client/src/plugins/{pageFile,channel}.ts`, `client/src/plugins/ViewFrame.tsx`,
  `client/src/files/OwnersFile.tsx`, `sdk/test/plugin/view.test.ts`, `sdk/plugin-api/api.json`, `sdk/releases/1.0.0-dev/`

- [x] tests of the refusals first: `openLink` without the person's click, from a page in the background, twice for one click (`acts.take`); more
      than 200 paths; a message with a bad shape; a read-only file
- [x] `picture` and `hasFiles`; reads end with their page, as `text` and `bytes` do
- [x] ➕ the window fetches fewer than 8 pictures at once and asks again after a 429: it has 8 places for pictures' bytes on their way
- [x] `openLink`; not there: core's dialog "There is no `docs/x.md`. Make it?" only when it can be made, else a notice in words;
      ➕ `files.make` gets the `makes` that the dialog showed, and `stale` means asking again
- [x] `openLink` with an `http(s)` address: a page of the Browser (`browser.open`), beside the file with `split`; no other scheme
- [x] `kept` and `keep`: in the window's memory, by pane and generation, gone with the pane; over 1 KiB refused
- [x] `savePicture`: the name's last part only; one act, one picture; when the window knows of no act (a drop, the menu's Paste) it asks, as
      an upload does
- [x] unit tests in the SDK and the client; the spec in Chromium and WebKit with an opener that has `write` and **no right at all**: a picture drawn
      from its `Blob`, a link to its own kind and to another, a split, a file made, a picture pasted twice under one name, a web address,
      a value kept over a reconnect, a refusal
- [x] green before task 4

### Task 4: The editor: no line numbers, notes on drawn blocks, and ⌘B [model: opus]

**Files:**
- Modify: `sdk/editor/src/{api,notes}.ts`, `sdk/view/src/{file,types,channel}.ts`, `sdk/test/plugin/{view,editor}.test.ts`, `client/src/plugins/frameKeys.ts`,
  `client/src/plugins/frameKeys.test.ts`, `client/src/plugins/ViewHost.tsx`, `client/e2e/{files-editor,files-beside}.spec.ts`,
  `sdk/plugin-api/api.json`, `sdk/releases/1.0.0-dev/`

- [x] `createEditor(…, { lineNumbers: false })` leaves the numbers and the active line's gutter out; a plugin that wants them at times adds
      CodeMirror's own (`view.lineNumbers` of `editor.js`)
- [x] `notesIn(state)` gives out where the notes are (from, to, number; never what they say), and a block drawn in place of lines gets the numbers of
      the notes in it (`widgetMarker` of the gutter)
- [x] the window tells a page of a `write` opener which chord is bold's: `Meta+KeyB`, only while the left panel has it by its
      preset (`holderOf`, `presetKey` in `sdk/src/keymap.ts`; `appKeys` gives chords without commands); never when the person gave that key
      to a command themselves (ADR 0078), and to no other page
- [x] ➕ the window tells an open page again when its keys change, so a key the person gives away is that command's at once
- [x] the page: for that chord ask `onBold`'s handler; true ends it there, false or no handler hands it to the app as before
- [x] tests: a table of scheme, own key, opener with and without `write`; the spec: ⌘B in the text reaches the page, beside the text
      the left panel closes, in the bundled editor nothing changed; a note
      in a drawn block shows its number
- [x] green before task 5

### Task 5: Verify acceptance criteria [model: sonnet]

- [x] every row of the design's "Core's part" is there, and each refusal it names has a test
- [x] the trial (`../agentloft-markdown/trial/`) still runs on this build
- [x] the full suites once: `cargo test`, clippy, fmt; `pnpm -C sdk typecheck` and `test`; `pnpm -C client typecheck`, `lint`, `test`;
      `pnpm -C client e2e` in both engines. No desktop e2e without the owner's word: it opens windows on his Mac
- [x] no new failure; an old one is named, with how it fails on `main`: at `678737e5`, the same as on this branch,
      `sdk/test/exports.test.ts` (2 tests: `package.json` exports `./drawing.ts`, the list does not name it) and
      `client/e2e/tabs-centre.spec.ts:336` (both engines, every run: the tab `two` stays unselected)

### Task 6: Update documentation [model: sonnet]

- [x] `docs/plugins/guide.md`: a page that shows what lies beside its file; a value it keeps; notes on drawn blocks; the key for bold
- [x] `docs/design/023-markdown/design.md`: the final names, and what this plan settled (Overview)
- [x] `CLAUDE.md`: the state, and the rules that are code with their tests; `docs/handoff.md`
- [x] move this plan to `docs/plans/completed/` (left in place: the harness moves it after all phases)

## Post-Completion

- Merging into `main` and the release (0.12.0) are the owner's word. The plugin's release needs that version.
- By hand, in the desktop app: ⌘B in a document and beside it.
