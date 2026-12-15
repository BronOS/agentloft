---
worth: later
added: 2026-12-15
---
# test key driver and latency tool nits

- The driver matches the app by display name; overdue keys can arrive as a burst; a run aborted midway writes no
  partial log; very low rates are not checked; Enter keys are counted in p99.
- The clipboard restore after `--paste` overwrites what the person copied during the run (check changeCount);
  `items == 0` passes when pasteboardItems() is nil but types exist.
Test tooling only; needs a driver rebuild and a new Accessibility grant, so batch with the next driver change.
