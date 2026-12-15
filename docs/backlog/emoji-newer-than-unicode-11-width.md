---
worth: yes
added: 2026-12-15
---
# emoji newer than Unicode 11 are one cell in xterm.js and two in the grid

xterm.js with addon-unicode11 counts them as one cell; alacritty_terminal as two, so a line holding one is shifted after
a snapshot. Fix candidate: newer width tables on both sides (xterm.js unicode-graphemes addon), then check with
`fixtures/terminal/known-gaps.rec`. Spec review ruling B4.
