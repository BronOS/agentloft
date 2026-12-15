---
worth: yes
added: 2026-12-15
---
# a dead key followed by a letter it cannot compose sends the accent twice

In the desktop app, Option+e then x sends `´´` (same millisecond) and no x; Terminal.app sends one `´` (and also drops
the x). The page sends each onData once, so the double comes from xterm.js 6.0.0: likely CompositionHelper finalizing on
x's keydown plus the compositionend 0 ms timer reading the textarea again. Unconfirmed: test mode now writes
events.json, so one run of Option+e x in test mode gives the trace. Then fix in the page or report upstream.
