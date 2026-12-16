---
worth: later
where: daemon/src/terminal/osc_filter.rs
added: 2026-12-16
---
# a palette OSC can carry any text to a guest

A guest's stream drops every OSC but the palette ones (OSC 4, 10, 11, 12 and 104), so that colours still draw
the same. A palette sequence's argument is free text, though: a program can put anything there, and the guest's raw
stream carries it (xterm.js ignores what it cannot parse, so nothing shows on screen). Only what the program itself
prints reaches it, and a guest watches that program anyway; the gap is a side channel past the title filter. Fix:
pass a palette OSC only when its arguments parse as colours. From the security review of round 3 (RN3, run 011).
