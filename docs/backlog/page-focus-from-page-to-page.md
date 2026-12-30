---
worth: later
where: client/src/plugins/frameFocus.ts
added: 2026-12-29
---
# a page that takes the keys from another page is not noticed

The guard (ADRs 0032, 0067) hears that the focus leaves the window's own elements. When it goes from one plugin's page straight to
another's, the window gets no event. So while the person types in one page (the editor, a mail's search) a second page in sight can call
`focus()`, get the keys, and have what it sends counted as made in it: the window goes by which frame has the focus. A link that a page
follows and a picture it saves are not counted so (ADR 0079): there core asks. Only with a panel over the centre does it look, every
150 ms (`onFramePress`). There a grab is undone where the pointer is seen (Safari, Firefox); for a finger and in a Chromium before 159
the browser's word of the person's typing in the first page passes for a press in the second.

Chrome since 159 closes it by itself: a page gets the focus only right after a press in it. From reading the code; not tried.

Looking all the time is small (one check each 150 ms). What it needs first is a way to tell a press in the second page from typing in the
first, where the pointer is not seen: else a tap from one page into another is undone, and pauses it.
