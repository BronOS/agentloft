---
worth: yes
where: client/e2e/tab-row.spec.ts, client/e2e/font.spec.ts, client/e2e/goals/14-view-sandbox.spec.ts
added: 2026-12-18
---
# three Chromium e2e specs are flaky on the Mac

The first two seen on the first Mac run (M2 Max, macOS 27.3); both pass on Linux and most runs here.

- `tab-row.spec.ts` › "two windows share the layout, not the view": five ArrowRight presses on a focused resize
  separator sometimes leave the pane at its even width (630.5, wanted more than 650.5). 1 failure in 3 runs of the
  spec alone, 1 in 2 full runs. Not yet known whether the keys are lost or the other window's layout event puts the
  old size back.
- `font.spec.ts` › "changing the font of an open terminal changes its cell size": the cell size did not change within
  10 s after the second font, once, while cargo tests ran beside it; it passes alone.
- `goals/14-view-sandbox.spec.ts` › "the frame has exactly allow-scripts", in the project `isolated`: the click on
  "Probe the sandbox" brought no result at all in 10 s, once (2026-12-29), as the first test of a full run with 3 workers,
  right after the chromium run. Not seen again: once alone as the first of a fresh run, 10 fresh runs with 3 workers, 80
  cold starts with 10 workers and 60 runs with 6. In those last 140 each press and click reached the page, and the window
  never took the focus back. The trace of the failure was gone. A lost first click is what ADR 0067 is about, so keep the
  trace if it comes again.

Read the traces (`client/test-results/`) before changing the waits: a lost key would be a product bug.
