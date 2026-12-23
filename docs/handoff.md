# Handoff: what is next (2026-12-22, the Browser of Step 3.5 built)

For a fresh session on any machine. Read `CLAUDE.md` and `docs/design/foundations.md` first, then this.

## Where things stand

Steps 3.1 (daemon core), 3.2 (layout and desktop) and 3.3 (the plugin runtime) are done. Their reports are
`docs/spikes/step-3.1.md`, `docs/spikes/step-3.2.md` and `docs/spikes/step-3.3-deno.md`.

Step 3.4 (agents) is done. It was built and checked on the owner's Mac, and the owner tried it with the real Claude
Code and Codex and approved it. Its report is `docs/spikes/step-3.4.md`: what was built, the reviews, QA, the try-out,
and what is not verified. In short:
- **Adapters are plugins (ADR 0033).** The bundled Claude Code and Codex adapters run on them.
- **One status core computes for every agent tab**, from the adapter's hook reports.
- **The send gate puts in a text only when the agent waits for it**, with nothing the person is typing, and not while
  the person's own turn runs (ADRs 0036, 0039). A view's send may type one line of the person's words after its text
  (ADR 0040). Every send gets one outcome.
- **An agent keeps whose work started it (ADR 0034).** The owner's agent starts normally in an untrusted folder
  (ADR 0035).
- **No providers in agentloft: the agent's own config decides (ADR 0037).** Codex gets a home that core builds, and
  the person's hooks keep their trust there (ADR 0038).
- **Two more bundled plugins:**
  - Latest reply: a tab's latest reply, with notes sent back to an agent. It is Annotate's first form.
  - Agents from agents: `aloft agent list|open|send|wait`, so an agent can start and drive other agents.
- **Built from the owner's try-out:**
  - ask before closing a tab;
  - a folder picker and folder completion in New project;
  - the project menu and Share in the title bar;
  - the close button's side;
  - in the desktop app, a project in its own window.

Plugin API 1.0 grew `ctx.agents`, `view.sendToAgent`, a view's send default and `composeNotes`. The release is still
`1.0.0-dev`, so the API may still change shape.

The suites as QA counted them at the close, on `caa08de` on the Mac:
- `cargo test` 1688 passed, none failed;
- the SDK 242, and the plugin SDK's own 67; `deno-host` 57;
- client unit 731;
- Chromium e2e 322, none failed or flaky;
- the bundled plugins' own tests:
  - Claude Code 41 and Codex 34;
  - Latest reply 70 and 27;
  - Agents from agents 23 and 6;
- the stand-in 27;
- desktop unit 59, and its e2e 41;
- the bench's gates all pass, idle 17.8 MB.

Every command in `CLAUDE.md` passes, and none changed a file. WebKit e2e waits for the Linux run.

## Open from Step 3.4

Run these before relying on the parts they cover. Until then they are the step's open risks.
- **The by-hand probes added at the end** (`scripts/check-agent-clis`, run by the owner in an ordinary terminal, never
  from a tab, a test or CI):
  - the typed line's Enter in its two variants;
  - whether Codex turns bracketed paste on before its composer, and over which screens. A text queued for a new Codex
    tab is pasted once paste mode is on, so a start-up screen with paste on would take it.
  - Codex's quiet start at a resume.
- **The Linux half, on the owner's VM:**
  - the suites with WebKit e2e;
  - the peer rule's Linux path (`SO_PEERCRED` and the ancestry from `/proc`).

  Step 3.4 ran on the Mac only.

Backlog items filed in Step 3.4:
- `daemon-stop-inside-the-enter-wait.md`: a daemon stop while a delivery's Enter waits leaves the text unsubmitted.
- `isolated-agents-drive-their-own-children.md`: an isolated agent cannot drive the agents it opened.
- `a-guest-s-act-lists-every-terminal.md`: a guest-aware plugin answering a guest lists every terminal (worth: soon).
- `linux-subreaper-for-the-peer-rule.md`: on Linux, a double fork escapes the peer rule to the local shell.
- `codex-sandbox-reaches-aloft.md`: in Codex's default sandbox a command cannot reach `aloft`. It is a known limit in
  the plugin guide.
- `agent-default-title-on-the-write-side.md`: an agent tab's default title is stored as if the person gave it.
- `compose-notes-names-what-it-is-about.md`: `composeNotes` always says "reply".
- `remote-public-address-and-listen.md`: for Step 3.6, below.

## Now: Step 3.5's first half, the Browser

Built on the branch `design/015-browser`, without a team; its report is `docs/spikes/step-3.5-browser.md`. Left:
1. the owner's try-out, then what it finds;
2. the suites on the Mac;
3. merge.

## Next: Step 3.5's second half, rooms

Rooms' core. Like the steps before, it gets its own brief agreed with the owner, then a short design and plan.

Inputs from 3.4:
- **Rooms' core is pull only** (foundations §4). An agent gets only a fixed pointer, through the adapter's notify
  method, and reads the text itself with its own `aloft room read`. Delivery stays behind the send gate.
  - The adapter API (ADR 0033) has no notify method yet. It is an addition to plugin API 1.0, best made before the
    release is cut.
  - Agents from agents is the smallest form of agents driving agents, through `ctx.agents.send` and the gate. Its caps
    live in the plugin.
- **The rights are reserved.** `rooms` is already a manifest right, and `ctx.rooms` answers `unavailable` (reason
  `reserved`) in the host library.
- **A room's auto-pause limit must be a setting.** The owner asked for it
  (`docs/backlog/room-auto-pause-limit-setting.md`). In cc-cockpit it is a constant 100 deliveries.
- **The Team plugin's port is Step 4**, on rooms. The owner called it one of cc-cockpit's most useful plugins.

## Then: Step 3.6, remote

It also gets the Browser's proxy for ports and sharing a page with a guest (ADR 0041).

Its brief starts with the owner's two requirements from the Step 3.4 try-out
(`docs/backlog/remote-public-address-and-listen.md`):
1. **A public address setting**: a host or domain with a port, such as `agentloft.example.com:8443`. Every guest
   invite and pairing link uses it in place of `localhost` or an IP, so a router's port forward works.
2. **Listen on**: localhost only (the default), all networks, or a chosen interface.
   - Changing it widens access: only from the trusted device, behind the desktop app's system dialog (ADR 0023).
   - Only with HTTPS: a real certificate for a domain, or the certificate pinned in the link for a bare IP (ADR 0013).
   - The sign-in endpoints are limited and check where requests come from.

Also before 3.6: `owner-devices-reach-widen-through-a-tab.md` (ADR 0021).

## Open backlog (`docs/backlog/`)

Before plugins are offered to anyone:
- `plugin-index-is-not-signed.md` and `tag-moved-and-update-banners-not-built.md`: the index, and what an update
  tells the person.
- `macos-reaper-misses-a-quick-orphan.md`: on a Mac, a plugin's program can still leave a process behind.
- `secrets-keychain-backend-and-migrate.md`: secrets are in a sealed file today.

Agents, beyond those filed in 3.4: `local-socket-is-a-way-out-of-an-agents-sandbox.md`. Its label says "before
isolated agents", and isolated agents shipped in 3.4. ADR 0034 names isolated mode and the CLIs' own sandboxes as the
boundary, and Codex's default sandbox refuses the socket (`codex-sandbox-reaches-aloft.md`). Decide whether it closes or
what it still asks for.

Before a later step: `transfers-not-built.md` (`ctx.transfers.offer` answers `unavailable` until the routes exist).

A plugin page and the keyboard (ADR 0032): `page-focus-pause-and-assistive-tech.md` (worth doing),
`page-focus-hover-gap.md`, `page-focus-tab-between-window-controls.md`, `execcommand-copy-in-a-plugin-page.md`.

Worth doing:
- Terminal fidelity: `dead-key-accent-doubled.md`, `emoji-newer-than-unicode-11-width.md`,
  `tab-stops-per-screen-and-on-resize.md`.
- Features asked for: `disconnect-another-device.md`, `install-the-daemon-on-a-server-over-ssh.md`,
  `slots-inside-a-plugin-view.md`.
- Tests that fill `/tmp`: `sdk-test-bins-left-in-tmp-when-killed.md`, `desktop-e2e-fixture-leaves-tmp-on-timeout.md`,
  `suites-leave-tmp-as-they-found-it.md`.
- `e2e-flaky-on-the-mac.md`: two Chromium specs that fail now and then on the Mac.
- `plugins-reach-ipv6-local-addresses.md`, `visible-key-checks-in-a-headless-compositor.md`.
- For checking and team runs: `aloft-lacks-project-add-and-settings-grant.md`, `run-only-decision-ids-in-code.md`,
  `team-wait-cannot-tell-a-stale-waiter.md`.

Later: `aloft-plugin-init.md`, `answer-before-events-about-its-target.md`, `daemon-review-nits-step-2.md`,
`docking-entry-never-placed.md`, `grid-small-fidelity-gaps.md`, `guest-seed-skipped-after-another-event.md`,
`key-driver-nits.md`, `local-ports-for-plugins.md`, `memory-of-a-big-tab.md`, `model-lock-held-across-commits.md`,
`notbuilt-terminals-port.md`, `no-tcp-cap-before-http-request.md`, `osc8-hyperlinks-not-in-snapshot.md`,
`palette-osc-can-carry-text-to-a-guest.md`, `plugin-program-exec-the-opened-file.md`,
`plugin-runtime-review-nits.md`, `restore-stats-folders-before-listening.md`,
`second-close-waits-on-the-store.md`, `settings-looks-different-from-the-mock-ups.md`,
`snapshot-size-and-attach-rate.md`, `tab-row-buttons-inside-the-tablist.md`,
`view-connect-twice-while-stopping.md`, `xterm-reset-outside-the-write-queue.md`.

## Lessons from the 3.4 run to carry over

- The real CLIs showed what no stand-in could. Claude Code takes an Enter that arrives in the same read as typed text
  as a newline, and Codex runs no hook before its first prompt. Both were found only with the real CLIs. A stand-in
  plays the facts already recorded. A rule about how another program reads its input needs a by-hand probe before it
  is called done.
- A rule that waits on another program reading should watch the program, not the clock. A fixed 50 ms pause after the
  kernel took the write still let a slow reader get the Enter with the rest. The Enter now waits for the agent's
  output.
- Reviewers who ran live reproduction scripts against a built daemon found the gate's worst defects. One example: a
  hook from the turn before ended the person's turn. The security review found the same defect by reading, and the
  reproduction showed it fixed.
- Show the owner early what an agent actually receives. The notes format was rebuilt after his first look at what
  Claude got.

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
