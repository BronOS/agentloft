---
worth: later
where: client/e2e/goals/23-resume.spec.ts, client/e2e/goals/13-view-hosts.spec.ts, desktop/e2e/open-folder.spec.ts
added: 2026-12-22
---
# Failures seen once on Linux, with many suites side by side

- `23-resume.spec.ts` › "Codex, through its bundled adapter, resumes its own session after a restart": the resumed
  session said "after 3 turns", wanted 2. Cause not known; it passed in the next full run and in 2 repeats. If a turn
  was really sent twice it is a product bug, so read the trace if it comes back.
- `open-folder.spec.ts` › "Close project closes the project's windows while another window remains": fixed in the test on 2026-12-22 after a second time. The window closed
  between the test's mouse press and its release (`mouse.up: Target page … has been closed`). It passed in 4 repeats.
- `13-view-hosts.spec.ts` in WebKit › "the right zone: the panel shows there, …": the setup's `page.goto` of the client
  never finished loading (60 s). It passed in 5 repeats of the spec. Again on GitHub on 2026-12-27 (run 52207465197,
  `11-keys.spec.ts:43`): the trace has one request, `/open`, with no response at all.
- The SDK suite (2026-12-22, straight after a full `cargo test`): `store: disk I/O error` in `layout.test.ts` and other
  daemons' tests at once; the rerun passed. `/tmp` is a 16 GB tmpfs and was 64% full afterwards; whether it had filled
  up is not known.
