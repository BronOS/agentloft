---
worth: later
added: 2026-12-15
---
# a hostile program's snapshot can still reach about 30 MB

Sides are capped at 500x200, attaches at 20 in a burst then 5 a second per connection, and a snapshot is kept under 8
MiB by trimming the scrollback, then dropping the normal screen behind an active alternate screen. What is left is the
screen itself: a program that gives every cell of a 500x200 screen its own colours, plus combining marks (capped at 16
a cell), makes a frame of up to about 30 MB, sent whole with a line on stderr. Encoding the worst case costs about 445
ms of CPU (release, off the runtime, one build at a time per connection). Options: compress repeated attributes in the
snapshot, or a frame budget that drops colours before text.
Also (round-0 review, N2 and N5 of run 011): the trimming halves the scrollback each step
(`daemon/src/terminal/snapshot.rs:252-258`), so a snapshot just over the budget loses half its history where most of
it would fit; a search for the most lines that fit keeps more. And a screen alone over the budget is sent anyway, with
a line on stderr (the case above).
