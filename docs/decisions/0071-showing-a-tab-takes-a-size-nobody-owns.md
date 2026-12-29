# 0071. Showing a tab takes a size that nobody owns

Status: accepted (2026-12-29; Oleg found the bug in daily use). Widens foundations §4 "only a person's gesture takes it".

## Context
A terminal has one size owner, and a tab switch detaches the tab before, so then nobody owns its size. Coming back, the window
told the daemon its viewport, which takes nothing. So after the right panel was closed on one tab, the others were still drawn
as narrow as beside it, until a key, or a move of the mouse for a program that hears it (Claude Code).

## Decision
While **nobody** owns a terminal's size, a window of the owner's takes it (`terminal.fit`) when the person shows the terminal
there, or gives it another place: a panel closed, a splitter moved, the window made larger.

- Only the window the person is in: visible, and with the focus.
- Never a size that somebody owns: that window keeps it, and this one says "Sized for another screen", as before.
- Not a refocus, a page shown again, or a new connection. Not a notice above the terminal that comes or goes: when another
  window lets the size go, the one that still shows the terminal does not take it.
- A guest's window never does.

The client decides, since the daemon does not know which window has the focus. A size that fits already changes nothing for the
program; the window only becomes its owner.

## Alternatives
- *The daemon gives the size to whoever attaches while nobody owns it.* A phone that reconnects would take it.
- *A field of `terminal.attach` that takes the size.* It saves one redraw as the tab appears, for a change of the protocol.

## Consequences
A tab is drawn once at its old size, then at the window's. After a daemon restart the size still waits for the first key: that
is a new connection.
