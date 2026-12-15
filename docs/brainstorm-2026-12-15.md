# cc-cockpit v2 foundations: brainstorm decisions (2026-12-15)

Agreed before the brainstorm: daemon + clients from day one; Rust daemon; web client, Tauri desktop shell;
terminal-first core with agent adapters (Claude first, Codex alongside); one permission layer (principals +
capabilities, one table, one enforcement point); one UI primitive (sandboxed document + port, placed in hosts);
one state store owned by the daemon (snapshot + changes); protocol schema first, codegen for Rust and TS; e2e on
macOS and Linux in CI; invariants in types/tests over prose. Keep: daemon as only authority, argv-only exec, send
gate + typed, silos + services, git-pinned installs, fakes-based tests. New repo; v1 stays in use until v2 hosts
Oleg's own work.

## Decisions

1. Plugin API: pure clean break. v2 API designed from scratch, no pull toward v1; plugins are rewritten.
2. In-app browser: proxy, client draws. Daemon proxies its local files and ports (own origin per port); Tauri shows
   them in a native web view, the browser client in an iframe or a new tab when framing is refused; external https
   loads directly in the client. No streamed web views, no Chromium on the server.
3. Plugin runtime: Deno, sandboxed. Plugin backends run in Deno processes; manifest-declared net hosts, paths and
   binaries become `--allow-*` flags the person approves at install. Accepted: `--allow-run` of a broad binary is an
   escape for that binary; native-addon npm packages don't run.
   Refined in design section 5: Deno never gets `--allow-run`; processes are spawned by the daemon (binary
   allow-list, argv-only, counted, group-killed). ADR 0003 and foundations §5 carry the refined form.
4. Plugin processes: the plugin declares its scope. `scope: "app"` = one process per machine, the project passed
   per call (account plugins: Gmail, Jira, Inbox, Speak); `scope: "project"` = one process per open project, read and
   write fenced to its folder (editor, files, Reviewer). Lazy start, idle stop.
5. Agent adapters: plugins. App-scoped Deno plugins that provide an agent (launch/resume argv, hook event → status,
   session id, skills/config setup). Claude's bundled; Codex's built in the same work to prove the contract. Core
   keeps the send gate, paste delivery and the typed rule; it trusts an adapter's status only for terminals that
   adapter launched. An adapter stays up while its agents run (hook deadlines, ~2 s for a blocking Stop).
6. Lifecycle: the daemon is a user service (launchd / systemd user unit, started at login or by the app) and
   outlives the UI. Oleg: "i agree with option 1, but can 'keep sessions alive' on close be configurable?" → a
   setting "When the app quits": keep sessions running (default) or stop all sessions (daemon exits, next launch
   starts fresh). Closing windows never stops anything. Daemon updates still restart ptys (agents resume).
7. Protocol source of truth: Rust serde types in the daemon; TS generated (specta or ts-rs), committed, guarded by
   a bytes test. JSON over WebSocket, binary frames only for terminal bytes. Versioning is ours.
8. Scope of the foundation run. Oleg: "I think on this step we have to be focused on foundation, plugins become
   later as additional run. But all listed will be needed in that time. I mean, the foundation has to provide
   API/support for future plugins". So: the base (daemon, Claude + Codex adapters, tabs/splits/groups, project
   windows, web + Tauri clients, plugin runtime with the UI primitive, Browser via proxy) plus the core parts of
   guests (a principal in the permission layer) and agent messaging (rooms' core). Team, the Inbox family, editor +
   Reviewer + Files + Annotate are later runs. Check: paper ports of those plugins against the API before freezing it.
9. Name: agentloft (repo and product), CLI `aloft`. Oleg: "ok, agentloft with aloft". Checked 2026-12-15: free on
   npm, crates.io, Homebrew; 5 small GitHub repos; no product found. Rejected: cockpit (Red Hat Cockpit), agents
   studio (crowded, Anaconda Agent Studio; `as` CLI), agdesk (`@zish/agent-desk` ships an `agdesk` CLI for Claude
   Code agents), agloft (one letter from Agiloft; "ag" doesn't read as agent), loft as CLI (Loft Labs).

## Design sections validated
1. Processes and topology  2. Permission layer  3. UI primitive and layout  4. Terminals and agents
5. Plugins  6. State and protocol  7. Repo, testing and docs (validated before the naming detour)

## Open questions round (from docs/v1-invariants.md)

A. Server flag → no flag, each rule keys on something principled. Approvals, tab toggles and invites from a browser:
   any owner device (widening access stays trusted-device only; guests never Allow). Secrets: an install-time setting
   `secrets: keychain | keyfile` (desktop installer → keychain, headless package → keyfile), never decided by the
   keychain's state; switched only by `aloft secrets migrate` from the local shell. Notices: every connected owner
   client, native in Tauri or in-page in a browser, plus the log.
B1. Child token: the daemon puts a token in the env of every child it spawns; a plugin's child acts as that plugin
    (its grants, never more), an agent's child as that agent; only a token-less process reads as the local shell
    (not a boundary: same OS user, a process can drop its env).
B2. Guest work: the daemon enforces it. A guest-originated call cannot use `processes.spawn`; it can only start an
    agent through the adapter's isolated mode (the adapter builds the argv and checks every flag in `--help`); the
    daemon refuses when the adapter has no isolated mode.
B3. Folder trust: an adapter method `trusted(folder) -> bool` from the agent's own config (Claude's
    `hasTrustDialogAccepted`, Codex's `trust_level`), read-only, re-read at each start; untrusted or unknown means
    isolated mode.
C.  Room mark: on at every join (as v1 today), the person's alone to turn off; the draft bit still holds a paste
    until the next prompt; delivery stays pull-only behind the send gate.
D1. Table scope: every transport goes through the one permission table: methods, events, a view's messages to its
    backend, and every HTTP route (proxy, SDK, plugin files, uploads/downloads), each declared in Rust and
    compile-checked. Nothing hand-checked.
D2. No sign-in mode: none. Tauri uses the token file; a local browser pairs through `aloft open` (a one-time link).
    No anonymous caller at all.
E.  Remote rows (v1-invariants 13, 14, 17): already answered by foundations §1 (the remote picker stays): carry all
    eight remote-server rules and the guest certificate pin.
E1. Proxy reach: only ports opened by the person or an agent (`aloft browser open`); guests only ports shared with
    them explicitly; loopback only (never the LAN, never the daemon's own port); files only inside the project folder
    (symlinks resolved and checked, `.git` refused, v1's outside-files rule); HTTP and WebSocket only.
E2. Tauri web views (Browser pages, proxied or external): no Tauri IPC or capabilities for page content; certificate
    errors rejected, no click-through; no `file://` navigation; new windows open in the system browser; downloads go
    through the save gate; JS dialogs, file choosers and auth prompts allowed (a person is at the screen).
F.  Transfers: daemon routes. The daemon owns `/d/<token>` and `/u/<token>`, the tokens, the temp-then-link writer,
    the name checks and the paste into a terminal; plugins ask through `ctx.transfers.offer(path)`; a drop on a
    terminal is the shell's. Tauri on the daemon's own machine gets no download ("Reveal in Finder"); Tauri on a
    remote daemon downloads through v1's save gate for remote windows.
G1. SDK skew: the manifest's `sdk` range is checked at install, update and enable, refused with "needs agentloft >= X";
    the marketplace hides entries the daemon can't run. A page never loads half-broken.
G2. Provenance: a static closure. A guest sees a plugin's views only when every plugin linked to it through services,
    in either direction (manifests and the project's provider picks), is visible to that guest. No run-time `via`;
    coarser than v1, fails closed.
G3. Send outcome: every send through the gate returns a handle that settles once: delivered, dropped (typed, closed,
    queue cleared) or refused; the caller (plugin or view) gets the event.
H1. Keychain: one master key in the keychain, every other secret encrypted with it in a file (at most one prompt per
    update); Developer ID signing and notarization before the public release. An unanswered or denied prompt leaves
    secrets "locked" (plugins say so), never a silent fallback to another store.
H2. Keep awake: a setting "Keep this machine awake": never / while agents are working (default) / always (servers).
    The daemon owns the holds with per-hold counting; the person's manual toggle is one more hold.
H3. Updates: signed, one click, never silent; waits until no agent is busy (or "update now"); the Tauri app and the
    daemon update together; Homebrew and deb installs get a notice and update through their package manager.

All open questions of docs/v1-invariants.md are answered (2026-12-15).
