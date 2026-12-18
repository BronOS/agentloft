---
worth: later
where: client/src/plugins/frameFocus.ts
added: 2026-12-18
---
# a Tab between the window's own controls lets a page's `focus()` through for one task

A Tab that moves the focus is the person's way into a plugin frame, so the guard lets the move after a Tab stand
(ADR 0032). It marks the Tab one task after its keydown and clears the mark a task later, or when focus lands on
one of the window's own elements. A Tab from one of the window's controls to the next lands in the window, but a
page that calls `focus()` in the task between the mark and that landing is taken for the Tab's own move: it keeps
the keys and is not counted.

Found by the security review's last round, after the wider cases were closed (a Tab a terminal keeps for
completion no longer counts). The window is a single task per Tab. A fix would compare where the Tab's move was
going (the next element in the tab order) with the frame that got the focus.
