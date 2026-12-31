---
worth: later
where: client/src/files/keys.ts (`focusFile`, `contentDrawn`), client/src/main/Main.tsx (`filePlaced`)
added: 2026-12-31
---
# a click in the tree just before a double click's file gets the keys leaves them with that file

Double-click a file in the tree and click the next one within some 40 ms: the next file opens, as it should, but the keys go
to the first file, which is no longer on show. The arrows then do nothing in the tree until the person clicks there again.

The window gives an opened file the keys two frames after it is placed, and once more when its content is drawn. It does not
look whether the person has clicked elsewhere since: `crossed` (`client/src/plugins/frameFocus.ts`) is asked only when a
press or its message comes after the keys moved, and here both came before. Seen in WebKit and in full Chromium (the
project `isolated`, given that spec), in 2 and 3 of 5 runs on 2026-12-31 of "a click in the tree just as a double click's file gets
the keys" in `client/e2e/files-tree.spec.ts` with `await expect(row(page, 'run.log')).toBeFocused()` after the text is there.

A likely fix: a look at another file (`waitingKeys` false) ends the keys' way to the one before, and brings them back when they
went there after the click.

Beside it: in Playwright's headless Chromium, a press made before the file got the keys and let go of after brings the keys back to the
tree's page, but to no row of it, so the arrows do nothing there either. The row's own `focus()` seems to be refused, since the
press is used up by then; the tree could give its row the keys when its window gets them.
