---
worth: later
where: client/src/plugins/frameFocus.ts (`guardFrameFocus`, `typed`)
added: 2026-12-26
---
# In Safari a page is paused when the person clicks in it right after Esc closed a dialog over it

The guard takes a page's focus for a grab when the person typed in the window since the pointer came over the page. In
Safari a dialog that opens and closes under a pointer that stays where it is brings no new `pointerover`, so after Esc in
the dialog the next click in the page looks like a grab, and the page is paused ("took the keys"). It needs the pointer
to rest over the page all the while; Chromium and the desktop app are fine.

Found by the end-to-end test of the tree's API (`client/e2e/files-api.spec.ts`), which moves the pointer away there.
A way out: count a key in a dialog as none, for it was not typed in what the keys go back to.

What is left of an older item: pages of the Browser (`WebFrame.tsx`) do not say when the keys leave them, as plugins' pages
do since then (`hasKeys`). After the window gave one the keys, Safari still counts a click in a plugin's page for it.
