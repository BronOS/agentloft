---
worth: soon
where: client/src/files/documents.ts (`closing`, `#panes`, `#forget`), client/src/plugins/ViewFrame.tsx (`hold`), client/src/plugins/frameFocus.ts (`giveFrameFocus`), client/src/main/actions.ts (`closeFile`)
added: 2026-12-31
---
# a file opened again while its tab still closes goes away after all, with what was typed in it meanwhile

**It can lose typed text**, without a word. What was typed before the close is safe.

The sequence: the person closes a file's tab and opens the same file again (a double click in the tree) before the daemon has
closed the pane. The daemon answers with the pane that is there, so the file comes up with the keys in it. Then the close gets there
and the tab goes. The person sees the file open, takes a few letters, and vanish; the letters are neither on the disk nor in a tab.

Why the letters are taken: a closing page is held by `inert` and a `blur`, but the second opening gives its frame the keys
(`giveFrameFocus`), and an `inert` frame that has them is typed in, in WebKit and in Chromium. Why they are lost: `closing` has made its last
look for unsaved text and marked the page (`#shut`) before `files.close` goes. As the pane goes, `#panes` finds text of a page
"the person just closed" and forgets it (`#forget`), its draft too. What is typed while the last save still runs is saved.

How often: the time to hit is from `files.close` to its answer, a few ms on this computer and a round trip on a daemon elsewhere.
A tab that went without typing was seen in 2 of 71 traced runs of the specs that close and open at once (the project
`isolated`, given `files-tree.spec.ts`). With `files.close` held back 300 to 400 ms, text was lost in Chromium, `isolated` and WebKit
in 7 of 12 runs: whenever its save had not gone out before the close (2026-12-31).

Not from the changes to the keys of 2026-12-31: `documents.ts`, `ViewFrame.tsx` and `actions.ts` are as before them, and the marking of
the page is in the releases since 0.3.0. No older build was run to see it.

A likely fix: opening a file whose pane this window is closing waits for that close, and then opens it anew. Beside it, a held page is
never given the keys. Test: `while a file closes nothing more is typed in it` (`client/e2e/files-typing.spec.ts`), with the file opened
again before the close goes on.
