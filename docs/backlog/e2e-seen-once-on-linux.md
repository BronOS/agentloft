---
worth: later
where: client/e2e/goals/23-resume.spec.ts, client/e2e/goals/13-view-hosts.spec.ts, desktop/e2e/open-folder.spec.ts
added: 2026-12-22
---
# Three e2e failures seen once on Linux, with many suites side by side

- `23-resume.spec.ts` › "Codex, through its bundled adapter, resumes its own session after a restart": the resumed
  session said "after 3 turns", wanted 2. Cause not known; it passed in the next full run and in 2 repeats. If a turn
  was really sent twice it is a product bug, so read the trace if it comes back.
- `open-folder.spec.ts` › "Close project closes the project's windows while another window remains": the window closed
  between the test's mouse press and its release (`mouse.up: Target page … has been closed`). It passed in 4 repeats.
- `13-view-hosts.spec.ts` in WebKit › "the right zone: the panel shows there, …": the setup's `page.goto` of the client
  never finished loading (60 s). It passed in 5 repeats of the spec.
