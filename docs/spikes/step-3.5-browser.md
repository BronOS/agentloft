# Step 3.5, first half: the Browser, what was built and how it was checked

Built on 2026-12-22 on the owner's Linux machine, on the branch `design/015-browser`, by one Claude session without a
team. The owner approved the brief, the design and the mock-up. The try-out is still to come.

## What was built

The design is `docs/design/015-browser/design.md`, with ADRs 0041 to 0043.

- **Pages** open in the right panel, a tab, a split or an overlay, up to 16 in a project. A page moved between the
  panel, a tab and a split keeps its state; moved to an overlay, it loads anew.
- **`aloft browser open|url|reload|close`**, and core's own skill that tells every agent about it.
- **Local files** come from the daemon, on a `localhost` port per folder, behind a key per device. A page opened in a
  hidden folder gets a port of its own. `.git` and files whose name starts with a dot are never served.
- **A folder outside the project** is asked for once; in the desktop app the yes goes through the system's dialog.
- **Dev servers and sites** load at their own address. A server that is not up yet is tried again every 3 s.
- **The desktop app** draws a page in a `<webview>` vetted by its main process; **browsers** in a sandboxed frame inside
  the daemon's `/page-frame`, and offer a new tab when a site refuses frames.
- **Guests** see that a page is open, and nothing of it.

Moved to Step 3.6 with the owner's yes: the proxy for ports, and sharing a page with a guest.

## Findings

- **The window's policy (CSP) must not open to the web.** The first version did, and a plugin's page in a browser could
  then go to another site with what it shows. Only `/page-frame` may frame the web now.
- **The keyboard.** Chromium and WebKit give a page no focus until the person has clicked in it; after that the window
  takes a grab back and pauses the page the second time (ADR 0032). In the app a `<webview>` could not take the keys
  even after a click.
- **WebRTC is under no page policy** in Chromium or WebKit: a local page written to leak can send out what it reads
  (`docs/backlog/webrtc-from-a-file-s-page.md`).

## The review

Codex (`gpt-6.2-sol`, high) stopped with its provider's cybersecurity filter and gave no findings. A fresh Claude
subagent reviewed the branch instead: eleven findings, ten fixed (`b62cbb0e` says which), and WebRTC left open. No
model of another vendor has reviewed this branch.

## Checks, on Linux only, on `b62cbb0e`

| Suite | Result |
|---|---|
| `cargo test` | 1725 passed, 1 ignored |
| clippy | clean |
| SDK | 242 passed, 1 todo; plugin SDK alone 67 |
| client unit | 735 passed |
| Chromium e2e | 333 passed, 9 skipped |
| WebKit e2e (podman) | 196 passed, 10 skipped |
| desktop unit, e2e | 65 passed; 49 passed, 1 skipped |
| bench | gates pass: idle 18.1 MB, echo p99 0.32 ms |

The SDK's first run failed with "disk I/O error" from the store in tests of other areas; the rerun passed (cause not
known, `docs/backlog/e2e-seen-once-on-linux.md`). The bundled plugins' tests (41, 34, 70 and 27, 23 and 6) and
`deno-host`'s (57) passed before the review's fixes, which touch neither.

## Not verified

- Anything on macOS: the suites, the `<webview>`, the app's shortcuts while a page has the keys.
- Safari itself (Playwright's WebKit on Linux only).
- A real agent using the skill.
- The owner's try-out.
