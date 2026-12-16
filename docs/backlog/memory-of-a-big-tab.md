---
worth: later
where: daemon/src/terminal/grid.rs, bench/
added: 2026-12-16
---
# an idle 500x200 tab holds about 18 MB, and the memory budget does not see it

QA in Step 3.1: 20 idle command tabs at 500x200 (the largest size), each having printed 400 coloured lines of 499
columns, make the daemon's RSS 374 MB; the idle daemon is about 10 MB. The bench's memory gate (< 50 MB) measures one
idle shell at its default size, so it would not notice if a tab's footprint grew. Options: a bench measure for N large
tabs with a budget per tab, and a look at what a cell costs in the grid (alacritty's cells plus the scrollback). 20
queued attaches of those tabs add only 27 MB, so attaching is not the cost. Left over from Step 3.1 (QA, run 011).
