---
worth: soon
where: sdk/test/exports.test.ts, client/e2e/tabs-centre.spec.ts
added: 2026-12-30
---
# two tests that fail on main

Both seen on main at e2288c84 (0.11.3), on the Mac:

- `sdk/test/exports.test.ts`, 2 tests: `./drawing.ts` is an export since c111ce2c, and the test's list does not have it. Add it to the list.
- `client/e2e/tabs-centre.spec.ts:336`, in Chromium and WebKit: on a phone, with a panel over all of the centre, a tab that comes in front
  by itself does not leave the panel. Not looked into: the app or the test may be wrong.
