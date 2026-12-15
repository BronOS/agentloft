---
worth: yes
where: daemon/src/terminal/grid.rs:48
added: 2026-12-15
---
# tab stops are one set for both screens and are not re-spaced on resize

The grid (as alacritty) keeps one set of stops; xterm.js keeps one per buffer, resets the alternate buffer's on leaving
it, and on resize adds stops every 8 columns from the last stop. Repro: a stop at 4, `?1049h`, cut, leave, `\tY` puts Y
at 4 live and at 8 after the snapshot. Real case: `tabs -4` in a shell rc plus a resize, or an attach while vim shows.
The comment "as alacritty and xterm.js do" in grid.rs is wrong for xterm.js.
