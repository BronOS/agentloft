# Step 3.7: files, what was built and how it was checked

Built from 2026-12-25 to 27 on the owner's Mac, on the branch `files`, by Claude sessions that worked through
`docs/plans/completed/20261225-files.md`. The owner approved the brief and the mock-up on 2026-12-25. On 2026-12-26 they
tried the editor and the tree in a browser and liked both; on 2026-12-27 drops, the Trash, Reveal and downloads, in
Safari and the desktop app, and all worked after one fix. On 2026-12-28, in the installed 0.3.0, a
path in a Claude tab and a drop on it worked too; a drop on Codex is not tried.

**This report is about what tests prove, and what they do not.** The last results, on the Mac and on GitHub's Linux, are
in `docs/handoff.md` under 0.3.0.

## What was built

The brief and the design are in `docs/design/020-files/`, with ADRs 0055 to 0060.

- **A file is a kind of pane.** The tree, a path in a terminal, `aloft file open` and other plugins ask core to open a
  file; core picks who shows it: a plugin's view, the person's command, the system's app, or core's own card and text.
- **Who opens what**: the latest install or choice wins, and what was before it comes back (Settings › Files,
  "Open with…").
- **Saving is core's**: typed text is the window's, a save compares with what was read, and a conflict is shown.
- **Two bundled plugins, on from the start**: the editor (with a picture view) and the tree of files.
- **Paths in terminals**, folders outside the project after a yes, and a skill that tells agents about `aloft file open`.
- **Downloads and uploads**, and files dropped on a terminal.
- **Files dropped on the tree**: an upload in a browser or from another computer, a copy by the daemon in the desktop
  app here. Built, but the real drag from Finder is not tried yet: the tests make their drops by script.

## The brief, line by line

"By hand" means that no test proves it; the step is in "Not verified yet". Specs are in `client/e2e/`, in Chromium and
WebKit, unless a path says otherwise. Each test named here was opened and read for this report.

### Opening a file is core's

| The brief says | Proved by |
|---|---|
| The tree asks core | goal 31, "look, change, …"; `files-tree.spec.ts`, "the panel is there in a new project, …" |
| A path in a terminal asks core | `files-paths.spec.ts`, "a path in a terminal opens at its line, …"; goal 31, the last walk |
| An agent's command asks core | `files.spec.ts`, "an agent's file is marked new: …"; `an_agent_opens_and_does_nothing_else` (`daemon/src/handlers/files_tests.rs`); goal 31. With the real agents: by hand |
| Another plugin asks core | `files-api.spec.ts`, "a click opens one file; …" |
| An opener is a plugin's view | `files.spec.ts`, "a plugin's page shows the file: …" |
| … the default editor | `the_editor_is_on_from_the_start` (`daemon/tests/plugins_bundled.rs`) |
| … a command of the person's | `files-commands.spec.ts`, "a type gets a command by the keyboard alone, …"; goal 31 |
| … the system's app | what may be opened, and that it is asked of the system: `desktop/test/shell.test.ts` with a stand-in for the system; the window's side: `client/src/files/systemApp.test.tsx`. That the app comes up: by hand |
| A plugin declares its types; the person adds their own | `an_opener_names_a_file_view_and_kinds_of_file` (`protocol/src/plugin/validate/tests.rs`); `client/src/settings/Files.test.tsx`, "a type is added with a command, …" |
| A tab or an overlay, also for the global default | `a_place_is_the_persons_else_the_openers` (`daemon/src/files/rules_tests.rs`); `Files.test.tsx`, the first and fourth test; goal 31 |
| The latest wins, the person's choice included; the one before comes back | property `the_latest_usable_rule_wins` (`rules_tests.rs`); goal 31, "who opens a type: …" |
| Only an install takes over, never an update | the same property; `an_update_opens_only_what_nobody_names`; end to end: `files.spec.ts`, "the latest plugin opens a type; …" |
| The approval says what is taken from whom; the tick can be taken off | `an_install_says_what_it_takes_over`; the same spec, with a third plugin installed without the tick |
| A plugin that is off in a project does not count there | the property (its `Switch`); the same spec |
| "Open with…" once, or from now on | `files-commands.spec.ts`, "“Open with…” runs a command in the file's place, …"; `files-editor.spec.ts`, "an SVG is changed as text, once and then always, …" |
| One file can have several views | the same SVG test: a picture and its text; `what_can_show_a_file_is_offered` (`rules_tests.rs`) |

### The tree

| The brief says | Proved by |
|---|---|
| On in every project, in the left panel | `files-tree.spec.ts`, "the panel is there in a new project, …" and "it is off where the person turns it off, …" |
| It follows the disk | "what an agent does on the disk shows, …" |
| What git ignores is dimmed and can be hidden | the first test and "the header's menu: …"; the rules: `daemon/src/plugins/ignored_tests.rs` |
| `.git` is never shown | `bundled/agentloft.files/test/model.test.mjs`; in the filter: `what_git_ignores_is_found_only_when_asked_and_git_s_own_never` (`daemon/src/plugins/search_tests.rs`) |
| A filter by path | "the filter finds by words of the path, …" |
| New file and New folder, on top and in the menu, in the chosen folder | "new files and folders: …"; goal 31 |
| The menu of a right click | "the right click has everything the design names, and Copy path copies the whole one", **written for this report**: Copy path had no test. Only Chromium reads the clipboard back |
| Rename (and move), Move to Trash | goal 31, "a file made, filled, renamed, moved and thrown away"; "the Trash asks first, …"; `daemon/src/plugins/trash_tests.rs`. All with the test's own Trash; the real one: by hand |
| Reveal in Finder; Show in file manager on Linux | the words, and that the app is asked: `client/src/files/FileCard.test.tsx`. That a window comes up: by hand |
| One preview tab; a double click or the first edit keeps it | the first test of `files-tree.spec.ts`; `files-typing.spec.ts`, "typing keeps the preview, …" (its name means the tab is kept); goal 31 |

### The editor

| The brief says | Proved by |
|---|---|
| Every text file nobody else claimed | `the_editor_is_on_from_the_start` |
| Colours without a plugin | `editor.spec.ts`, "a file in our colours, …"; that test sees TypeScript's; that each other language loads: `sdk/test/plugin/editor.test.ts`, "each one loads and reads its own" |
| Search and replace, go to line | `editor.spec.ts`, "the window's keys stay the window's, …"; goal 31 |
| Undo | `editor.spec.ts`, "one word changed: …" |
| Line numbers | `editor.spec.ts`, "typing in a large text, …" waits for them |
| It saves after a pause, on leaving and on Cmd+S | `files-typing.spec.ts`, "typing keeps the preview, …" (it presses Ctrl+S; the Mac's key: `sdk/test/plugin/view.test.ts`, "ctrl_or_cmd_and_s_saves_…") |
| A change on disk shows at once | `files-typing.spec.ts`, "a file changed on disk …"; `editor.spec.ts`, "a text from the disk leaves the caret, …" |
| Both changed: both are shown, the person chooses | `files-typing.spec.ts`, "changed by both: …"; goal 31 |
| A very large file is read only | from 5 MB: `the_limits_are_5_and_16_mb` (`daemon/src/files/tests.rs`); the editor with a file that may not change, a small one: `editor.spec.ts`, "a file only looked at: …" |
| A simple view of a picture | `files-editor.spec.ts`, "open, change and find in a file, and look at pictures" |
| What is not text: name, size, the system's app | `files.spec.ts`, "what is not text is core's card, …"; the button: `FileCard.test.tsx` |

### From the start too, uploads and downloads

| The brief says | Proved by |
|---|---|
| `src/app.ts:42` opens at that line | `files-paths.spec.ts`; goal 31 |
| An `aloft` command shows a file | `files.spec.ts`, "aloft file open shows a file in the window, …"; goal 31 |
| Download a file, a folder as a `.zip` | `files-download.spec.ts`; `daemon/src/transfers/download_tests.rs`; goal 32 |
| Upload files or a folder into the chosen folder | `files-upload.spec.ts`, "files and a folder go up from the tree, …"; goal 32 |
| They take the place of Reveal and the system's app, which are not there | goal 32, "what means the daemon's own computer is not offered: …" |
| Dropped on the tree | `files-drop.spec.ts`: a file, several, a folder, a closed folder, the empty space. The drops are made by script, and in Chromium one is a drag of the browser's own from the disk: a real one is by hand |
| On the person's own computer it is a copy | `daemon/src/transfers/copy_tests.rs`, `client/src/files/uploads.test.tsx`, `desktop/test/paths.test.ts`. No test goes the whole way in the app: by hand |
| Dropped on a terminal: its program gets the paths | `files-upload.spec.ts`, "files dropped on a shell: …" and "an agent gets the path at its empty prompt, …" (a stand-in agent); goal 32. The page is given the files by the test: a real drag is by hand |
| A taken name: keep both, replace or skip | `files-upload.spec.ts`, "a taken name is the person's to decide: …"; goal 32 |
| Progress, Cancel, nothing half done | "one that takes its time shows how it goes; …" there and in `files-download.spec.ts`; `nothing_half_done_is_left` (`daemon/tests/files_upload.rs`) |
| In a browser on the daemon's own computer too | the narrow specs run exactly there |

### A plugin's three ways

| The brief says | Proved by |
|---|---|
| A view of its own | `files.spec.ts`, "a plugin's page shows the file: …" |
| A view with our editor inside | `editor.spec.ts`: its plugin is such a view, not the bundled one; an author's page type-checks against the release alone (`sdk/test/plugin/releases.test.ts`) |
| An addition to the shared editor is not shut out | half: a page adds an extension of its own to the editor (`editor.spec.ts`, "a file in our colours, with the plugin's own extension …"). An addition from another plugin is not designed, so there is nothing to test |
| Saving and conflicts are core's in all | `files-typing.spec.ts` has them with a plugin's own plain field, goal 31 with the editor |

### The rules to keep, and guests

| The brief says | Proved by |
|---|---|
| A command gets the path as one argument, never a shell | `a_command_gets_the_path_as_one_word` (`daemon/tests/files_commands.rs`), with names full of shell signs |
| A view gets the one file it was opened for | `a_files_view_is_the_windows_for_one_generation` and `a_click_in_a_plugin_never_gives_its_own_view_more_than_its_right` (`daemon/src/handlers/files_tests.rs`); `files.spec.ts`, "an opener without any right to files …" |
| Outside the project: asked once, only the person says yes | `files-paths.spec.ts`, "a file outside is asked about …"; `showing_and_changing_are_two_yeses` (`daemon/src/handlers/folders_tests.rs`); `every_widening_method_needs_an_approval_from_a_window` has `folders.allow`; goal 31 |
| A save never loses an agent's change | property `nobody_s_write_is_lost` (`daemon/src/files/save_tests.rs`): another program writes between any two steps |
| Guests see no files | `files.spec.ts`, "a guest sees that a file is open, and nothing of it"; `a_file_is_opened_by_an_owner_or_an_unbound_agent_of_the_project` (`daemon/src/access/tests.rs`); `a_guest_and_an_agent_get_none` (`download_tests.rs`) |

## Section 9 of the design

| It asks for | Proved by |
|---|---|
| Two properties against a model | `the_latest_usable_rule_wins`, `nobody_s_write_is_lost` |
| Typed text survives | property `typed_text_survives_any_order` (`client/src/files/documents.property.test.ts`). In a window, `files-typing.spec.ts`: the daemon gone and restarted, other files in front of it, a closed window, a rename meanwhile, two windows where one clicks the next file |
| The fence's property covers every way in | `nothing_resolves_outside_the_root` (`daemon/src/plugins/fence_tests.rs`) drives what `files.open`, `view.file` and `terminal.paths` resolve with; uploads have their own, `an_upload_stays_in_the_project` (`daemon/src/transfers/upload_tests.rs`) |
| A view reaches no file after its pane moved on | `a_files_view_is_the_windows_for_one_generation`, `a_token_dies_with_its_pane_and_its_connection` (`files_tests.rs`) |
| The grant matrix has the new methods | `FileOpen`, `FileUse` and `FoldersAllow` in `daemon/src/access/tests.rs` |
| No token in any log | `a_file_token_goes_only_to_the_window_that_asked`, `a_save_s_token_and_text_go_nowhere_else` (uploads too) (`daemon/tests/no_secret_anywhere.rs`) |
| An update never takes a type, end to end | `files.spec.ts`, "the latest plugin opens a type; …" |
| A test plugin in `plugins/` with openers, with and without `write` | **not done so**: none there declares an opener. The specs write their own, of both kinds (`files.spec.ts`, `files-typing.spec.ts`) |
| Transfers: a cut at each step leaves nothing | `an_end_at_every_step_leaves_all_or_nothing`, `others_at_every_step_lose_nothing`, `a_crash_leaves_nothing_after_the_next_start` (`upload_tests.rs`); `a_download_ends_with_its_window_and_when_the_person_says_so` (`daemon/tests/files_download.rs`) |
| The two walks | goals 31 and 32 |
| By hand on the Mac and on Linux | not done; below |

## The reviews

Each task had a review by a fresh Claude subagent and its findings fixed before the next; they are in the commits
"address code review findings".

**A security review of the whole branch, by reading only.** It ran nothing, so these are a reader's findings and not
tested facts. It found sound: the one-time addresses, the fence and saving, what a view keeps, commands and the system's
app, folders outside, transfers and drops, the desktop app's smaller bridge, what guests and agents learn, plugins on
from the start, what is stored, and the new dependencies. It read less closely: the built SDK files, the specs,
`no_secret_anywhere.rs` and part of the tree's page.

Its one finding is fixed in `cc0aa3ec`, with tests: a file that an agent opened in a folder not yet allowed could go to
the system's app after "Show this folder", where ADR 0055 says that an agent never starts it.

## Bugs that the walks found

- **The whole window went blank** when a command came up over the work in a project with nothing in its tab row. Fixed in
  `b9c5fe54`, with a test. The same code is on `main`, so the quick terminal in an empty project probably does it there
  too; that was not run.
- **A double click did not keep its tab, or a quick click asked first**, now and then in WebKit. A run of
  `files-tree.spec.ts` at `7e3f8785` failed once on it. The window lost count of a click when the last one's answer, or
  the other page's word that the keys had left it, came in between. Fixed in `client/src/plugins/gesture.ts` and
  `channel.ts`, with tests.

## Checks made for this report

On the Mac, 2026-12-27, after both fixes.

| What | Result |
|---|---|
| Goals 31 and 32, 8 tests, six times over in each engine | 96 passed: 48 in Chromium, 48 in WebKit |
| `files-tree.spec.ts`, both engines | 40 passed |
| Goals 10 and 30, `files-paths`, `files-commands` (both engines), `overlays` (Chromium) | 52 passed |
| client unit, typecheck, lint | 1158 passed; clean |

The rest ran the same night, on the same Mac, at `7e3f8785`:

| What | Result |
|---|---|
| `cargo test`, clippy, fmt | passed |
| The SDK's, client's and desktop's unit suites, `deno-host`, every bundled plugin's own suite | passed |
| The bench | passed: idle 18.9 MB, echo p99 3.06 ms, ping p99 in a flood 0.09 ms, plugin host 36.1 MB |
| The tree with 20,000 files, on a quiet Mac, Chromium | open 301 ms, filter 300 ms, no gap over 17 ms in scrolling |
| The same in WebKit | open 484 ms, filter 335 ms, the longest gap in scrolling 34 ms |

The whole Playwright suite passed at `0c0a29da` on 2026-12-27, one engine after the other: Chromium 527 passed, 8
skipped; WebKit 371 passed, 11 skipped. At the same commit `cargo test` (2108), clippy, fmt, the SDK's, client's,
desktop's and Files plugin's unit suites passed. The desktop app's end-to-end suite: 63 passed, 4 skipped, 3 failed
(`open-folder.spec.ts` :112 and :142, `titlebar.spec.ts` :19). Those three need a window in front: the Mac's screen was
locked, and they fail on `main` then too. They are to be run once more with the screen unlocked.

WebKit runs one at a time and without pictures in its traces: on a Mac both leave surfaces behind in WindowServer, which
ended the owner's login session on 2026-12-27 (`client/playwright.config.ts`).

## Tried by the owner

On 2026-12-27, on the Mac, each once, and all worked: a drag from Finder onto the tree in Safari (after the fix below) and
in the desktop app; a file dropped on a shell, whose path came without Enter; Reveal in Finder; Move to Trash and Put
Back of a file; a download with its save dialog. The items below stay open for what this did not cover: folders, links and
other disks in the Trash, the other steps of the drag, the real agents, and another computer's daemon.

## Not verified yet

Only a person, or another system, can check these.

On the Mac, in the desktop app:
- [ ] The app as a whole: files in a project window, and in a window on another computer's daemon.
- [ ] The real Trash: a file, a folder, a link to a folder, and a file on another disk; then Put Back for each. No test
      ever used the real Trash; the system's call was only compiled.
- [ ] Reveal in Finder, for a file and a folder, from the tree, the card and a tab's menu.
- [ ] The system's app: a `.pdf` by Open in its app, and by "Open with…". A `.command`, an `.app`, a `.dmg` and an alias
      are refused in words.
- [ ] A download's save dialog, also in a window on another computer's daemon, and pressed with VoiceOver.
- [ ] A drag from Finder onto a terminal: a file, several, a folder; on a shell and on the real agents. The paths are
      quoted, come in one paste, and there is no Enter. Also a picture dragged from a web page.
- [ ] A window on another computer's daemon: both Upload items, a drop on a terminal, "Paste the path"; no Reveal and no
      system's app.
- [ ] Paths in the real Claude Code's and Codex's output open on a click.
- [ ] A drag from Finder onto the tree, in the app on this Mac. If nothing arrives, the commit "files dropped on the
      tree" is the one to do again. Each step says what should be seen:
      1. One file from the Desktop, held over a folder: its row is marked. Let go: the Mac may ask once whether
         agentloft may read the Desktop; after a yes, "a.md is in docs/", and the row is chosen. The original is still
         there.
      2. The same after a no to that question: the words name System Settings › Privacy & Security › Files and Folders.
      3. Held over a closed folder for a second: it opens, and the drop can go on into a folder inside.
      4. A folder with a `.git` and a link in it: neither comes, and the words say how many were left out.
      5. The same file again: Keep both, Replace, Skip. A big folder: the line "Copying …", then Cancel.
      6. Esc in the middle of a drag, and a drag out of the window: no mark stays. A drop on the filter, on the title
         bar and on the editor: nothing opens.
      7. A picture dragged out of a web page: it is on no disk, so it goes up like an upload.
- [ ] The same drag, steps 1, 3, 4 and 6, into Safari, into Chrome, and into a window of the app on another computer's
      daemon: "Uploading …" in place of "Copying …".
      The owner's first real drag, into Safari on 2026-12-27, was marked right and then opened the file in agentloft's
      place. Safari gives a drop to the last element the files were over, and nobody hears of it once that one has left
      the document. The window's cover now stays there while the page does. After that their drag worked; which of the
      steps it covered was not noted.

In browsers and elsewhere:
- [ ] Safari and Chrome themselves, with the real file dialog left open for a while: no second question after it.
- [ ] An older desktop app with a newer daemon.
- [ ] Two real computers. Goal 32 plays the other one with a proxy on this Mac.

On the finished branch:
- [ ] The whole Playwright suite, which last ran at `37482580`, and CI.
- [ ] The tree's budget with 20,000 files on a busy machine. The numbers above are a quiet Mac's; earlier runs on a busy
      one took up to 2.4 s to open and 1.5 s to filter, and the test allows more there, so it does not prove the budget.

On Linux, nothing on this branch was compiled or run:
- [ ] The build and every suite.
- [ ] Saving: the exchange of two files in one step, extended attributes, access lists.
- [ ] The Linux half of the fence, and the Trash with and without a desktop.
- [ ] Show in file manager, and that a `.desktop` file is refused.

## Where it differs from the design

- The find button is in the editor's page, not in core's bar; Upload is beside the filter, not in the panel's head.
- "Open" does not say with what, and the tree does not follow the tab in front.
- Copy path copies the whole path, from `/`. The brief and the mock-up do not say which one.
- After the daemon's port changes, text of an open conflict is not offered again: its draft belongs to the old address.
- A new file sometimes opens in Safari without the keys in its text (`docs/backlog/safari-new-file-without-the-keys.md`).
