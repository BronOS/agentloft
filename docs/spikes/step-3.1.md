# Step 3.1: daemon core (run 011): integration report

Step 3.1 built the store, the permission layer (owner devices, `aloft open` pairing, read-only guests by invite link,
revoke), terminal tabs that survive a daemon restart, and the web client (main window, settings, guest view). This
report is T6's and QA's: the five goals checked by hand in a real browser and as specs, the Verify rounds, the suites,
the bench and CI. Brief: the run's `brief.md`; decisions D-1 to D-27. State at the end: main 12a4bf9.

## The goals

Each goal was tried by hand in Chrome against a daemon on throwaway data (its own data folder and HOME under `/tmp`,
`/bin/sh` as the shell), then written as a spec in `client/e2e/goals/`, run in Chromium and WebKit on the fixture's
real daemon. Each negative check has a positive control beside it.

| Goal | Spec | Result |
|---|---|---|
| 1. `aloft open` prints a one-time link; second use is refused; refused inside a tab; loopback only | `1-open.spec.ts` | passes |
| 2. A folder by path; Shell, a menu entry and "Command…" in order; argv never through a shell; the dropdown | `2-tabs.spec.ts` | passes |
| 3. Browser closed and reopened: same shell process and screen; daemon restart: same projects, tabs, ids, order and settings, shells fresh, commands stopped with Run again (D-4); still signed in; 127.0.0.1 redirects | `3-restart.spec.ts` | passes |
| 4. A guest per scope (D-2) in a second window (D-1): sees its scope only, cannot type (D-3), no other project, path or settings; removed, its window ends at once | `4-guest.spec.ts` | passes |
| 4. Revoke on the wire: a guest removed mid-flood gets no answer to a request written after the removal response, and its socket ends with 4403 before that response arrives; the credential stays dead | `daemon/tests/goals_wire.rs` | passes |
| 5. Settings pages: projects and the guest list, live; axe clean in both schemes | `5-settings.spec.ts` | passes |

Added in QA round 1: `6-open-questions.spec.ts`, one test per question the reviewers left open (keys typed while the
daemon is down, the Share dialog closed mid-request, an instant exit with closeOnExit, case twins, a folder gone at a
restart, an OSC 8 `javascript:` link); all pass at 12a4bf9.

The two-minute expiry of a pairing link is checked by the unit test `daemon/src/auth/pairing.rs`
(`expires_after_two_minutes`), not end to end: a spec would wait two minutes.

## Verify

Two code reviews (correctness, security), blind QA, and the fixes, in rounds until nothing was left to fix. The full
list is the run's `verify.md`.

- **Fixed (12 fix tasks and D-24):** 3 musts: migrations rebuilding a table with foreign keys on cascaded every tab
  and guest away (fix-2); hostile terminal output held locks that froze `state.sync` for every client (fix-4); a
  "Command…" tab's title showed its argv to guests (D-24). Then 22 shoulds and many nits, among them: orphan
  programs when a close raced a start (fix-1); keys lost after Run again or a tab switch, pastes over 64 KiB, and
  keys typed while disconnected run later in a fresh shell (fix-3, fix-7, fix-8); program titles and every OSC but
  the palette kept from guests (fix-5, fix-10, fix-11); per-identity connection caps, the redeem rate limit no longer
  holdable by another local process, `aloft open` with no secret in argv (fix-5, fix-9); a device's name in the
  browser's own day (fix-5); Disconnect moved to 3.6 (D-25); removing a device ends its guests (D-26); owner devices
  reaching `access.widen` through a tab recorded for 3.6 (D-27, ADR 0021).
- **Measured, not changed:** 20 queued attaches of 500x200 tabs add 27 MB (but 20 idle such tabs are 374 MB: backlog);
  a resize ahead of queued output leaves no garbled line at rest; the emoji screen sweep (`cap_marks`) costs the
  emoji tab 10 to 15% throughput and other tabs nothing; the guest title filter adds 0.03 to 0.06 ms a chunk; the
  flood ping rise after fix-4 was noise (0.08 to 0.16 ms before and after).
- **CI races found and fixed:** the pty kill handle stored after the reader could take it (a product race: a
  process that ignored SIGHUP could outlive the daemon); the sdk tests running binaries that cargo re-links on every
  build (now each test file runs its own copy); timing bounds in `goals_wire`, the digest test and the aloft agent
  test.

## Suites and bench (macOS, this Mac, at 12a4bf9)

- `pnpm -C client typecheck`, `lint`: pass; `pnpm -C client test`: 119 passed. `cargo fmt --check`, `cargo clippy
  --all-targets -D warnings`: pass. `cargo test`: 439 passed, 1 ignored. `pnpm -C sdk typecheck`: pass; `pnpm -C sdk
  test`: 111 passed, 1 todo (the known OSC 8 gap, `docs/backlog/osc8-hyperlinks-not-in-snapshot.md`).
- `pnpm -C client e2e` (Chromium and WebKit, goals included): 115 passed.
- Bench, release, `--echo-p99-ms 10 --flood-ping-p99-ms 50`, on f7bf850 (the last daemon change that touched output),
  7 runs: idle RSS 10.0 to 11.2 MB (< 50), echo p99 0.12 to 2.7 ms (< 10; the 2 ms outliers in the build before it
  too), flood ping p99 0.08 to 0.13 ms (< 50): pass. Both gates fail on an impossible budget (exit 1), as CI checks.

## CI

`.github/workflows/ci.yml` runs every layer on `ubuntu-latest` and `macos-latest`; the e2e step runs the goals in
WebKit too (timeout 25 minutes). The macOS hosted runner is acquired since 2026-12-16 (it had not been before).

- Run 49802122633 on 12a4bf9: **macOS green, every step** (cargo test, sdk 111, e2e 115 with all six goal
  specs in both browsers, bench RSS 9.8 MB, echo p99 0.36 ms, flood ping p99 0.20 ms). **Linux failed** in `cargo
  test` on `viewers::socket_tests::a_slow_viewer_is_resynced_without_stalling_the_others` (`viewers.rs:1128`): the
  test calls a slow viewer caught up after 300 ms of silence, while its fresh 8 MB snapshot can still be queued on a
  slow runner; a timing bound in the test, first seen here, 0 of 50 locally (30 under CPU load). Routed to the lead.
- The previous run on 68102a1 (49729426645): Linux green, every step (e2e 113, the goal specs and `goals_wire`
  named in the log); macOS failed only on the aloft agent test's timing (fixed in bd6a5a0).

## Backlog

- Closed in T6: `no-websocket-ping-or-idle-timeout.md` (the server pings every 10 s and drops a silent connection
  after 25 s: `daemon/src/server/tests.rs`, `a_silent_connection_is_dropped_and_its_size_freed`).
- Closed at Close: `macos-ci-runner-never-acquired.md` (the runner runs on every push);
  `pairing-link-visible-in-ps-on-linux.md` (`aloft open` hands the link to LaunchServices in its own process on macOS
  and only prints it elsewhere, so no opener's argv carries it).
- Kept: `snapshot-size-and-attach-rate.md` (now with the round-0 nits N2, halving the scrollback, and N5, an
  over-budget screen sent anyway); `daemon-review-nits-step-2.md` (`CLOSE_LINGER` still 5 s; the rest unchecked);
  `owner-devices-reach-widen-through-a-tab.md` (also covers an owner device rotating kept lines out of `access.log`,
  N-c); `no-tcp-cap-before-http-request.md` (still no header timeout); the others unchanged.
- Added: `fold-terminal-exit-into-terminal-changed.md` (3.2), `settings-looks-different-from-the-mock-ups.md`,
  `memory-of-a-big-tab.md` (Q1), `restore-stats-folders-before-listening.md` (Q3),
  `run-again-keeps-the-old-runs-agent-connections.md` (N3s, 3.4), `one-input-queue-for-the-page.md` (fix-8 notes,
  R2-N2), `second-close-waits-on-the-store.md` (R2-N1), `palette-osc-can-carry-text-to-a-guest.md` (RN3),
  `notbuilt-terminals-port.md` (N4), `model-lock-held-across-commits.md` (N6), `xterm-reset-outside-the-write-queue.md`
  (N14).
- Not filed: N8 (one folder added twice in different case makes two projects): on this Mac the second add finds the
  first project (by file identity), one after the other and also at once (0 of 40 concurrent pairs made two); on a
  case-sensitive system the two names are two folders, so two projects are right.
