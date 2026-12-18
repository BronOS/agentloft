# Handoff: what is next (2026-12-18)

For a fresh session on any machine. Read `CLAUDE.md` and `docs/design/foundations.md` first, then this.

## Where things stand

Steps 3.1 (daemon core) and 3.2 (layout and desktop) are done; their reports are `docs/spikes/step-3.1.md` and
`docs/spikes/step-3.2.md`. Step 3.3 (the plugin runtime) is built, verified and tried by the owner, on Linux only:

- **Plugins.** A manifest (`plugin.json`) read by one type; an approval in the daemon's plain words; installs from a
  git tag, the index or a linked folder, in two steps (stage, approve); on per project; uninstall keeps data unless
  asked (ADRs 0027, 0030).
- **Backends.** One Deno process per app or project, on a bundled Deno pinned by sha256, talking to the daemon over
  its own pipes; files, fetches to public hosts, programs and sign-ins go through the daemon's fences (ADRs 0024,
  0026). Lazy start, idle stop, restart with a backoff, `failed` on the fourth crash in five minutes.
- **Views and actions.** Sandboxed pages in tabs, panels, overlays and bar slots, read through per-device tickets
  (ADR 0028); actions in the frame, toolbar, menus and the command palette; a page never takes the keyboard by
  itself (ADR 0032).
- **Guests** see only guest-aware plugins the owner made visible, as main-area tabs, under a static closure over
  service links (ADRs 0015, 0031).
- **The SDK.** `agentloft:plugin` for a backend, `/sdk/1/view.js` for a page, served by the daemon (ADR 0029); the
  API is ADR 0025, the guide `docs/plugins/guide.md`. The release is still `1.0.0-dev`.
- **Screens and commands.** Settings › Plugins (installed, Discover, a plugin's page with its settings, permissions
  and log), the desktop app's own dialogs before an install, a settings grant or guest visibility, `aloft plugin`
  and plugins' own `aloft <command>`.

The goal specs are `client/e2e/goals/` (13 to 20 for 3.3). Verification was two blind reviews (code and security,
three rounds) and QA's blind pass; the suites as QA counted them on the last commit of the step, on Linux: cargo
1342 passed and 1 ignored, sdk 225, client unit 405, Chromium e2e 207 (1 skipped), WebKit e2e 110 (2 skipped),
desktop unit 57, desktop e2e 35 (1 skipped); bench idle 16.1 MB, echo p99 0.46 ms, flood ping p99 0.19 ms.

## Before Step 3.3 goes into main: the checks on a Mac

Nothing of Step 3.3 ran on macOS, and no branch is pushed for a CI run there: the owner runs these on his Mac
(`docs/backlog/plugin-runtime-not-run-on-macos.md`). Run the suites (`CLAUDE.md`, Commands; `scripts/fetch-deno`
first), then look at what only a Mac has:

- the file fence: `fence_macos.rs` and the walk that knows the data folder by identity (`Held`, `walk_up`,
  `F_GETPATH`); opening `..` needs read permission on each folder above;
- ending a plugin's programs: the macOS `kill_tree` (`proc_listchildpids`) was never compiled on the build machine;
- the folder watch on FSEvents, and the other macOS paths of the reach code (`files`, `watch`, `fetch`);
- Deno's net deny list on macOS (the spike measured Linux: `docs/spikes/step-3.3-deno.md`);
- the memory watch of an install's `git`, which reads one process there
  (`docs/backlog/git-memory-watch-on-macos-reads-only-the-leader.md`);
- typing into a plugin page in the real desktop app: a press inside the frame is read by the app's main process;
- one engine of the client e2e: `pnpm -C client exec playwright test --project=chromium`
  (`pnpm -C client e2e -- --project=chromium` does not pass the flag on).

Add what was measured to `docs/spikes/step-3.3-deno.md`. A difference is a refusal in the flags function or the
fence, or its own backlog item.

## Next: Step 3.4, agents

From the roadmap (`foundations.md` §8, Step 3 item 4): the adapter API, the Claude and Codex adapters, the send
gate, `aloft hook`, skills. Like the steps before it gets its own short design and plan, and runs as a team (the
team-lead skill, which starts with Shape: a brief agreed with the owner before anyone is hired).

Inputs from 3.3:
- An adapter is a plugin (foundations §4, §5). The manifest has no `agent` entry yet, and it refuses unknown fields:
  adding one is an addition to the API. `ctx.agents` and `ctx.rooms` are reserved names in the host library that
  answer `unavailable` (reason `reserved`); the rights `agents.read`, `agents.open`, `agents.send` and `rooms` are
  already manifest values.
- API 1.0 is not cut. The guard that allows only additions within a major arms when `sdk/releases/1.0.0/` is written
  (`pnpm -C sdk release 1.0.0`); until then the API may still change shape. Decide in Shape whether the agent API
  lands before the cut.
- `contributes.skills` is read from the manifest and nothing installs them yet.
- A handler's `From` already names an agent as a caller, and a call's cause narrows only for a guest (ADR 0024):
  what an agent's cause may do is 3.4's to decide. An agent never calls `plugin.install` or `access.*`
  (foundations §2); a plugin's command run by an agent through `aloft` is the open case.
- "Send to agent" is designed as a popover and not built (`docs/backlog/send-to-agent-popover.md`); a mark per
  agent in the menus waits for the adapter to set it (`docs/backlog/agent-glyph-per-agent.md`).
- The test plugins in `plugins/` and their `probe` command are how a test reaches a backend from outside; a new area
  adds verbs there, QA's files.

## Open backlog (`docs/backlog/`)

Before plugins are offered to anyone:
- `plugin-index-is-not-signed.md`, `tag-moved-and-update-banners-not-built.md`: the index and what an update tells
  the person. The default index, `github.com/BronOS/agentloft-plugins`, exists and lists no plugins yet.
- `plugin-runtime-not-run-on-macos.md`, `git-memory-watch-on-macos-reads-only-the-leader.md`: the Mac.
- `secrets-keychain-backend-and-migrate.md`: secrets are in a sealed file today.

Before a later step:
- `owner-devices-reach-widen-through-a-tab.md`: before remote devices (3.6); ADR 0021.
- `local-socket-is-a-way-out-of-an-agents-sandbox.md`: before isolated agents (ADR 0011).
- `transfers-not-built.md`: `ctx.transfers.offer` answers `unavailable` until the routes exist.

A plugin page and the keyboard (ADR 0032): `page-focus-pause-and-assistive-tech.md` (worth doing),
`page-focus-hover-gap.md`, `page-focus-tab-between-window-controls.md`, `execcommand-copy-in-a-plugin-page.md`.

Worth doing:
- `dead-key-accent-doubled.md`, `emoji-newer-than-unicode-11-width.md`, `tab-stops-per-screen-and-on-resize.md`:
  terminal fidelity.
- `disconnect-another-device.md`, `new-tab-menu-seeds-agents-not-installed.md`,
  `install-the-daemon-on-a-server-over-ssh.md`, `slots-inside-a-plugin-view.md`, `send-to-agent-popover.md`:
  features asked for.
- `sdk-test-bins-left-in-tmp-when-killed.md`, `desktop-e2e-fixture-leaves-tmp-on-timeout.md`: tests that fill
  `/tmp`.
- `plugins-reach-ipv6-local-addresses.md`, `visible-key-checks-in-a-headless-compositor.md`.

Later: `agent-glyph-per-agent.md`, `aloft-plugin-init.md`, `answer-before-events-about-its-target.md`,
`bundled-plugin-also-linked-is-refused.md`, `daemon-review-nits-step-2.md`, `docking-entry-never-placed.md`,
`grid-small-fidelity-gaps.md`, `guest-seed-skipped-after-another-event.md`, `key-driver-nits.md`,
`local-ports-for-plugins.md`, `memory-of-a-big-tab.md`, `model-lock-held-across-commits.md`,
`notbuilt-terminals-port.md`, `no-tcp-cap-before-http-request.md`, `osc8-hyperlinks-not-in-snapshot.md`,
`palette-osc-can-carry-text-to-a-guest.md`, `plugin-program-exec-the-opened-file.md`,
`plugin-runtime-review-nits.md`, `restore-stats-folders-before-listening.md`,
`second-close-waits-on-the-store.md`, `settings-looks-different-from-the-mock-ups.md`,
`snapshot-size-and-attach-rate.md`, `tab-row-buttons-inside-the-tablist.md`,
`view-connect-twice-while-stopping.md`, `xterm-reset-outside-the-write-queue.md`.

## Lessons from the 3.3 run to carry over

- Test from the outside early. Until one test started a backend on the real host library, every unit test passed
  and no real plugin could start; black-box suites against a real daemon found what the unit tests of each area
  could not.
- Tests remove their throwaway folders when they end, killed runs included. Leftover test folders filled a 16 GB
  `/tmp` during verification, and the failure showed up elsewhere as a store error.
- A command that reads stdin must be asked to: `aloft <command>` hung in every tool shell whose pipe never closes,
  until stdin became opt-in (`--stdin`).
- Check an engine's behaviour before deciding on it. "Make the frame inert" was chosen and then found not to stop a
  page from taking the keys in either engine (ADR 0032).
- `deno task`, and `deno` without `--no-config` in `deno-host/`, rewrite the root `package.json`.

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
