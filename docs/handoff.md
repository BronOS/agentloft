# Handoff: what is next (2026-12-17)

For a fresh session on any machine. Read `CLAUDE.md` and `docs/design/foundations.md` first, then this.

## Where things stand

Step 3.1 (daemon core) is done; its report is `docs/spikes/step-3.1.md`. Step 3.2 (layout and desktop) is built and
tried by the owner: the layout per project (splits, tab groups, the left, right and bottom panels, the overlay stack,
frames), New tab menu entries and `aloft overlay`, keyboard schemes, project windows, the Electron app (ADRs 0022,
0023) and `aloft service`. Its machine checks are `docs/spikes/step-3.2.md`. The goal specs are
`client/e2e/goals/` (1 to 6 for 3.1, 7 to 12 for 3.2), in Chromium and WebKit, on Linux and macOS in CI.

## Next: Step 3.3, the plugin runtime

From the roadmap (`foundations.md` §8, Step 3 item 3): the Deno host, manifest and capabilities, views and actions,
`ctx`, versioned SDK serving, installs. The API freezes only after paper ports of Team, Inbox with Gmail, the editor
with LSP, and the Reviewer. Like 3.1 and 3.2 it gets its own short design and plan, and runs as a team (the team-lead
skill, which starts with Shape: a brief agreed with the owner before anyone is hired).

Inputs from 3.2:
- The left panel is in the foundation and docks terminals like the right and bottom ones (D33 in the 3.2 run). A
  list of the tabs in it, a sessions view, is a plugin: a first view to place in the `left` zone.
- The layout API is public: `sdk/test/layout-cases.ts` drives every layout intent through the public client, with
  its refusal, as a plugin would.
- A view's hosts (zone, slot, tab, overlay) are foundations §3. The zones and the overlay stack are built, and so are
  frames (a title and buttons their opener sets), for terminals so far.
- ADRs for the runtime: 0001 (a clean API break), 0003 (Deno), 0004 (process scope), 0015 (SDK skew, guest
  visibility).

## Open backlog (`docs/backlog/`)

Before a later step:
- `owner-devices-reach-widen-through-a-tab.md`: before remote devices (3.6); ADR 0021.
- `local-socket-is-a-way-out-of-an-agents-sandbox.md`: before isolated agents (ADR 0011).

Worth doing:
- `dead-key-accent-doubled.md`, `emoji-newer-than-unicode-11-width.md`, `tab-stops-per-screen-and-on-resize.md`:
  terminal fidelity.
- `disconnect-another-device.md`, `new-tab-menu-seeds-agents-not-installed.md`,
  `install-the-daemon-on-a-server-over-ssh.md`: features asked for.
- `visible-key-checks-in-a-headless-compositor.md` (soon): the Linux typing checks without a person.

Later: `answer-before-events-about-its-target.md`, `daemon-review-nits-step-2.md`, `grid-small-fidelity-gaps.md`,
`key-driver-nits.md`, `memory-of-a-big-tab.md`, `model-lock-held-across-commits.md`, `notbuilt-terminals-port.md`,
`no-tcp-cap-before-http-request.md`, `osc8-hyperlinks-not-in-snapshot.md`, `palette-osc-can-carry-text-to-a-guest.md`,
`restore-stats-folders-before-listening.md`, `second-close-waits-on-the-store.md`,
`settings-looks-different-from-the-mock-ups.md`, `snapshot-size-and-attach-rate.md`,
`tab-row-buttons-inside-the-tablist.md`, `xterm-reset-outside-the-write-queue.md`.

## Lessons from the 3.2 run to carry over

- The daemon promises no order between a method's answer and the events about what it did: a client or a test listens
  before it calls, and handles events first.
- A failure on one CI system only is read from its traces: a failed e2e uploads `client/test-results/` for five days.
  The Chromium project sends a Windows user agent on every system (`client/README.md`).
- WebKit runs off Ubuntu through Playwright's server in a container (`CLAUDE.md`, Commands).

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
