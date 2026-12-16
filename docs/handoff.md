# Handoff: what is next (2026-12-16)

For a fresh session on any machine. Read `CLAUDE.md` and `docs/design/foundations.md` first, then this.

## Where things stand

Step 3.1 (daemon core) is done: built, reviewed (code, security, QA), tried by the owner, and green in CI on Linux and
macOS (commit 6f6298a). Its report is `docs/spikes/step-3.1.md`; open items are in `docs/backlog/`, none blocking.

## Next: Step 3.2, layout and desktop

From the roadmap (`foundations.md` §8, Step 3 item 2): zones, splits and tab groups, project windows, the Electron
shell, launchd and systemd services. Like 3.1 it gets its own short design and plan, and runs as a team (the team-lead
skill in claude-config, which starts with Shape: a brief agreed with the owner before anyone is hired).

Start by shaping it with the owner. Inputs:
- The screens are designed: `docs/ux/` (start at its README; `screens/`, `system/`, the open questions in
  `open-questions.md`). Every Step 3 screen follows them.
- Decided with the owner on 2026-12-16, on the Linux machine:
  - The desktop app is Electron, not Tauri (ADR 0022). Native apps per system stay a later option.
  - The client ships its fonts: Inter for the interface, JetBrains Mono as the default terminal font, served by the
    daemon (no network). Tests must not depend on the machine's fonts (they wait for the fonts before measuring);
    `e2e/layout.spec.ts` fails at 2x on Arch today (Liberation Sans fallback, 1.4 px off). `docs/ux/system/` names SF
    first: update it to match. A small first task of 3.2.
- `desktop/` holds the Step 2 Tauri spike (typing in WKWebView), to be replaced by the Electron frame; `sdk/src/xterm/`
  the terminal pieces the web client and the desktop share.
- Backlog for 3.2: `fold-terminal-exit-into-terminal-changed.md` (change both clients once).
- An open question from the owner: switching tabs with the keyboard (Ctrl+Tab) does not work in a browser, which keeps
  the key. The desktop shell can take it; settle the shortcut in the 3.2 brief.
- Linux is part of 3.2 (systemd service): try it on a real Linux machine, not only in CI.

## Lessons from the 3.1 run to carry over

- Before the owner's try-out, do every step you give him yourself in the running build; check light and dark themes
  and that everyday actions (new, close, rename) are visible to the mouse. In 3.1 he found about ten such issues
  himself.
- When the owner's answer may change a decision, tell the builder to hold until he answers (two settings were built
  twice in 3.1).
- No clock in tests: wait for a state or count events. Five CI failures in 3.1 came from timing assumptions.
- Keep the machine awake during long runs (`caffeinate -i` on macOS, `systemd-inhibit --what=idle:sleep` on Linux); an
  idle sleep stopped the 3.1 team overnight.
- Reviewers run what they doubt against the built daemon, not only read: the worst stall in 3.1 was found by probing.
