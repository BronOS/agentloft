---
worth: yes
where: desktop/e2e/fixture.ts
added: 2026-12-18
---
# a desktop e2e test that times out leaves its `/tmp/al-e2e-*` folder

`desktop/e2e/fixture.ts` gives each test a throwaway data folder under `/tmp/al-e2e-*` and removes it in `done()`.
A test that times out, or a run that is killed, does not get there, and the folder stays with its daemon's store
and logs until a later run's sweep, which removes only folders three hours old. Found in Step 3.3's verification,
when leftover test folders filled `/tmp` within one long session.

To do: make the removal a Playwright fixture's teardown (it runs after a timeout too); the sweep at start stays for
killed runs.
