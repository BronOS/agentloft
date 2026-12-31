---
worth: later
where: sdk/editor/src/api.ts (`takeKeys`), client/src/files/keys.ts
added: 2026-12-26
---
# In Safari a new file sometimes opens without the keys in its text

New file in the tree, a name, Enter: the file opens in the editor, and about once in 15 times in WebKit its text does not
have the keys, so the person has to click in it first. Chromium and the desktop app are fine.

Seen in `client/e2e/files-tree.spec.ts` (the filter's rows), in a folder of 1,500 files with another file shown as a
preview before; the cause is not known. A near one is fixed: the editor asked for the keys once, right after its text came
into sight, when WebKit may still refuse them; now it asks again once the text is drawn (Enter on a file: 60 of 60 runs).
To find this one, log `focus` and `blur` in the window and in both pages, as was done for that.

2026-12-31, a likely cause: WebKit refuses the keys to a text that has just come into sight for longer than the editor asked
(some 100 ms), and now the editor asks for up to a second. That mended a file closed and opened again (`files-paths.spec.ts`).
This case is not shown to be mended: it did not come in 40 runs, with the change or without it.
