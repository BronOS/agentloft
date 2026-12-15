---
worth: later
added: 2026-12-15
---
# small grid fidelity gaps left after Step 2

- On resize, the normal screen behind the alternate one is cut, not reflowed; saved cursor and wrap flags differ.
- Blink, overline and SGR 1016 (pixel mouse) are not kept.
- less.rec cut 3487 (and QA's seeds at 4007, 4439): the "continues the line above" flag after an overwrite of the last
  column (ruling B5, allowed by name in fidelity.test.ts).
- grid.rs:81-88: DECRC after the terminal grows taller lands 3 rows low.
Each is worth fixing only if a real program shows it; the unknown is whether one does.
