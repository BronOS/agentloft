---
worth: yes
where: client/e2e/tab-row.spec.ts, client/e2e/font.spec.ts
added: 2026-12-18
---
# two Chromium e2e specs are flaky on the Mac

Seen on the first Mac run (M2 Max, macOS 27.3); both pass on Linux and most runs here.

- `tab-row.spec.ts` › "two windows share the layout, not the view": five ArrowRight presses on a focused resize
  separator sometimes leave the pane at its even width (630.5, wanted more than 650.5). 1 failure in 3 runs of the
  spec alone, 1 in 2 full runs. Not yet known whether the keys are lost or the other window's layout event puts the
  old size back.
- `font.spec.ts` › "changing the font of an open terminal changes its cell size": the cell size did not change within
  10 s after the second font, once, while cargo tests ran beside it; it passes alone.

Read the traces (`client/test-results/`) before changing the waits: a lost key would be a product bug.
