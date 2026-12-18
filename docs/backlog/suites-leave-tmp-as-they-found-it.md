---
worth: yes
where: scripts (a check run after each suite), client/e2e/fixture.ts, daemon tests' temp folders
added: 2026-12-18
---
# no check that a test suite leaves `/tmp` as it found it

Several suites leaked folders into the temp folder in Step 3.3 (the SDK's binary copies, `agentloft-qa-plug-*` per
test, `al-e2e-*` after a timed-out spec), and nothing noticed until `/tmp` filled. Each leak was found by hand.

To do: a small check that lists the temp folder's `agentloft-*`, `al-e2e-*` and `al-h-*` entries before and after a
suite and fails when the suite added any, run by QA's full pass (and CI when it runs).
