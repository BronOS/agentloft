# agentloft: foundations

agentloft is a place to work with coding agents all day: terminals at its core, agents (Claude Code, Codex, any
other) run in those terminals through adapters, and plugins add everything else. It is the successor of cc-cockpit
(v1), rebuilt on what v1 taught: a daemon with clients from day one, one permission layer, one UI primitive, one
state store.

This document is the source of truth for the foundation. It is a living document: edit it in place when a decision
changes, and record the change as an ADR in `docs/decisions/`. Never add a section that "overrides" an earlier one.

Status: designed (brainstorm of 2026-12-15, `docs/brainstorm-2026-12-15.md`); nothing is built yet.

## Principles

- **The daemon is the only authority.** Clients draw and ask; plugin hosts ask; the daemon decides who is asking
  from the connection it authenticated, never from a payload.
- **The terminal is the core object, not an agent.** Core code never names a specific agent.
- **One of each:** one permission layer, one UI primitive (plus declarative actions), one state store, one change
  model, one protocol.
- **Rules as code.** A rule that can be a type, a compile error, a generated table or a test is one. Prose holds
  only what cannot.
- **Fail closed.** Unknown, missing or unreadable means refuse or hide.
- **Every wait is bounded.** Each request, hook and CLI call has a deadline.
- **Exec is argv-only.** Never through a shell; untrusted text travels as one argument or on stdin.

Kept from v1 unchanged in spirit: the send gate and the `typed` rule, plugin data silos plus services, git-pinned
installs, tests with fakes and temp dirs that never touch the person's real data, `~/.claude` or `~/.codex`.

## Non-goals of the foundation

- Windows (macOS and Linux only).
- Streamed web views: no Chromium on the server (the Browser is a proxy, the client draws).
- A compatibility layer for v1 plugins (clean break, ADR 0001).
- Concrete plugins: Team, the Inbox family, the editor, Reviewer, Files, Annotate and Speak are later runs. The
  foundation provides the APIs they need, checked by paper ports (Roadmap, step 3.3).

## 1. Processes and topology

**One daemon per OS user per machine**, written in Rust, run as a user service (launchd agent on macOS, systemd
user unit on Linux), started at login or by the desktop app when it is not running. It owns everything with state or
authority: ptys and their terminal grids, the state store, the permission table, every child process (plugin hosts,
agents, language servers), the HTTP and WebSocket listener, and the proxy for local files and ports.

**Clients draw and ask:**
- **Web client:** a TS single-page app in React, served by the daemon itself, so a client always matches its daemon.
- **Desktop:** Tauri. A window per project loads the web client from the local daemon or a remote one, plus native
  extras: menu bar, notifications, Dock, native child web views for the Browser, file drops.
- **`aloft`:** a small Rust CLI that talks to the daemon over a local socket. Hooks call it, so it starts fast and
  exits 0 silently when the daemon is down.

**Children of the daemon:** Deno plugin hosts (§5); agents in ptys, launched through their adapter plugin (§4); and
any process a plugin runs through the daemon's process API, counted against that plugin.

**Connections:** one WebSocket per client view, carrying JSON messages and binary terminal frames (§6). Local clients
authenticate with a per-user token file readable only by the owner; remote clients through sign-in modes, devices
and guest invites, all principals of the same permission layer (§2).

**Remote:** the desktop's server picker connects to another machine's daemon (built-in SSH tunnel or a direct link)
and opens its projects in windows like local ones. There is no "server mode": a server is a daemon with no desktop
attached.

**Lifecycle (ADR 0006):** the daemon outlives the UI. Closing windows never stops anything. A setting, "When the app
quits", is either *keep sessions running* (default: terminals and agents go on, the next launch reconnects) or *stop
all sessions* (sessions end, the daemon exits, the next launch starts fresh). "Stop agentloft and all sessions" is
always available as an explicit off. Updating the daemon itself restarts the ptys: agents resume, shells reopen
fresh. The UI must make running work visible, since running agents use memory and tokens after a "quit".

## 2. The permission layer

**Principals.** The daemon decides who a caller is from the connection it authenticated:
- **Owner device:** the local token file, or a paired remote device. One device is *trusted* (the local one at
  install).
- **Guest:** invited into one project, read or write, with the plugins shown to them.
- **Plugin:** id, scope (`app` or `project`), and the capabilities approved at install.
- **Agent:** an `aloft` call from inside a terminal the daemon started, identified by that terminal's token.
- **Local shell:** an `aloft` call without a terminal token (the person at a prompt).

**Capabilities** are named rights with an optional target: `terminal.write(tab)`, `layout.edit(project)`,
`secrets(plugin)`, `access.widen`, `plugin.install`, and so on. Grant rules:
- **Owner:** everything, but `access.widen` (new devices, sign-in modes, guest invites, binding beyond loopback) only
  from the trusted device; other owner devices may only narrow (revoke, disconnect).
- **Guest:** read or write within its project and the plugins shown to it.
- **Plugin:** what its manifest declared and the person approved (§5); the same list produces its Deno flags (OS
  reach) and its protocol grants.
- **Agent:** its own terminal and project; never `access.*` or `plugin.install` (a prompt-injected agent must not
  reconfigure access or install code).

**One enforcement point.** Every protocol method is declared in Rust with its required capability and how its target
is read from the request; a method without a declaration does not compile. Dispatch checks the grant live on every
call, so a revoke applies to the next message. Every event type declares who may see it, filtered at each
connection's single outgoing sink. File and port proxy routes go through the same check. Unknown or missing means
refuse.

**Review aid:** a generated method → capability table is committed with a snapshot test, so any change in who may do
what shows in a diff. **Audit:** every widening of access and every refused call goes to `access.log`.

## 3. The UI primitive and layout

**Two primitives:**
- **View:** a sandboxed document (HTML from the plugin's package) plus a message channel to its plugin backend,
  routed client ↔ daemon ↔ plugin host.
- **Action:** declarative chrome with no document: id, icon, label and a *place* (tab menu, terminal hover, overlay
  toolbar, command palette, tab switch). A click is an event to the plugin backend.

A view is placed in a **host**: a **zone** (left, right or bottom panel), a **slot** (a fixed-height area in the
shell's chrome, such as the top-bar strip), a **tab** (a pane among terminals; splits and tab groups take it like any
pane) or an **overlay** (the stack over the window; Esc pops it; a toolbar of actions). A view knows its host only
through a `host` field and its size.

**Instances:** every client view gets its own instance of a view. The backend sees each connection with
`from: { principal, client }`; shared state lives in the backend.

**Sandbox:** an iframe with an opaque origin (no `allow-same-origin`), the daemon's CSP, and a path token per device
and plugin. Tauri uses the same iframe; only the Browser's proxied pages use native child web views.

**SDK and theme:** the daemon serves versioned, immutable SDK bundles (`/sdk/<version>/…`), the component stylesheet
and theme variables. A plugin pins the SDK version it was built for.

**Layout** is per project and owned by the daemon, the only writer of zones, tab order and the group tree (splits and
tab groups). Clients send small intents naming ids. Per client view: selection, focus, zoom and pane sizes. Nothing
done elsewhere (another client, a plugin, an exit) moves a client's keyboard to another terminal.

**Core's one view-level feature: send to agent.** A view asks, core shows its confirm popover, and the text goes
through the send gate (§4). Notes, Ask and the Reviewer's extras are plugin features of later runs.

**The Browser (ADR 0002):** the daemon proxies its local files and ports, each port on its own origin; Tauri shows
them in a native child web view, the web client in an iframe, or in a new tab when the page refuses framing. External
`https://` pages load directly in the client.

## 4. Terminals and agents

**Terminals.** A pty in the daemon (`portable-pty`) with a terminal grid (`alacritty_terminal` or `vt100`, chosen by
the skeleton spike). The daemon:
- sends each client view numbered chunks, and a snapshot (as ANSI) on connect or resync, which xterm.js redraws;
- answers the program's terminal queries itself (cursor position, device attributes); clients never reply, and their
  replies are dropped;
- does flow control, pausing pty reads while every viewer is behind;
- keeps one size owner: the last person to type, or "Fit to this screen". Only a person's gesture takes it.

A terminal runs an argv (no shell) or the login shell. Where it sits (tab, pane, bottom Terminal panel) is layout,
not a kind.

**`typed`** is set only from a person's keystrokes (owner or write guest) and is sticky for the terminal's life.
Plugin text to a typed terminal is refused and its queued plugin texts are dropped.

**Agents (ADR 0005).** A terminal launched through an adapter is *claimed* by it. Adapters are app-scoped plugins
providing an agent:
- `launch(opts)` and `resume(sessionId)` → argv and env;
- `onHook(event, payload)` → `{ status?, sessionId?, title? }`;
- `setup(project)` → the agent's config: hooks pointing at `aloft hook`, skills, MCP.

Statuses: `starting`, `busy`, `waiting`, `needs-you` (a permission prompt), `exited`, and `unknown` when the adapter
is down (nothing is sent then). The daemon trusts an adapter's status only for terminals that adapter launched, and
an adapter stays up while its agents run.

**The send gate** (core, as in v1): delivery only at `waiting`, as a bracketed paste plus Enter with paste markers
stripped; text starting with `/`, `!`, `#` or `&` refused; queued while busy; one delivery per Stop.

**The hook path:** the agent runs `aloft hook <event>`; the terminal's token in its env identifies it; the daemon
passes the event to the adapter and gets the status back, within a budget (about 2 s for a blocking Stop).

**Messaging between agents (rooms' core):** pull only. The adapter's notify method carries a fixed pointer (for
Claude, a Stop-hook block). Message text enters an agent only through its own `aloft room read`, fenced with a
per-delivery nonce and acked before it is dequeued. The auto-delivery mark, pause and resume are the person's alone.
Plugins own rooms; agents join by redeeming an invite.

**Skills:** plugins contribute `SKILL.md` folders; each adapter installs them its agent's way (`--plugin-dir` for
Claude). Nothing is written to `~/.claude` or `~/.codex`.

**Daemon restart:** agent terminals reopen with their resume argv; shells reopen fresh in the same folder.

## 5. Plugins

Clean break from v1 (ADR 0001); bundled plugins use only the public API.

**Manifest (`plugin.json`, API 2):** `id`, `version`, `sdk` (semver range), `scope` (`app` or `project`), `main` (a TS
or JS entry for Deno), and:
- `capabilities`: `net` (hosts), `files` (`$project`, `$data` or a declared folder, each read or write), `run`
  (binaries), `protocol` (core rights such as `agents.send`, `rooms`, `notify`);
- `contributes`: views, actions, `aloft` commands, skills, a settings schema (no regexes; secret fields), services
  (`provides`, `uses`, `collects`), and `agent` for an adapter.

**Approval:** install shows the capabilities in plain words for the person to approve; an update that widens them
asks again; a narrowing applies silently.

**Runtime (ADR 0003):** Deno, with the approved `net` and `files` as `--allow-net`, `--allow-read` and
`--allow-write`. Deno never gets `--allow-run`: `ctx.processes.spawn(argv)` asks the daemon, which checks the binary
against `run`, spawns argv-only, counts it (16 live children per plugin) and kills the process group on stop. Accepted:
an allowed binary runs unsandboxed; npm packages with native addons do not run.

**Processes (ADR 0004):** `scope: "app"` plugins run as one process per machine, with the project passed per call;
`scope: "project"` plugins run one process per open project, with file access fenced to that project's folder. Lazy
start, idle stop (adapters stay up while their agents run).

**The `ctx` API:**
- data: `storage` (key-value and a data folder), `secrets` (keychain on desktop, key file on a server), `settings`
  (global value plus per-project override), `oauth` (sign-in helper);
- between plugins: `services` (call and emit by name, plain data, the project's provider pick), routed through the
  daemon;
- UI: `views` (connections, post, open in a host), `actions`, `notify`;
- work: `terminals` (open, beside or into a group, never focus-stealing), `agents` (open, status, send through the
  gate), `rooms`, `processes`, `commands`;
- context: `projects` (open and close events; the current call's project for app-scoped plugins).

**Install:** a git URL pinned to a tag with its commit checked, the static marketplace index, or a linked folder for
development. `agentloft.*` ids are reserved for bundled plugins.

## 6. State and protocol

**One store:** SQLite in the daemon (`<data>/agentloft.db`, WAL): projects, layout, terminal records for restore,
installed plugins and their grants, devices, guests, settings, plugin key-value storage, rooms. Secrets never go in it
(keychain on the desktop, key file on a server). Migrations only move forward and back up the file first.
`AGENTLOFT_DATA_DIR` overrides the folder; tests always set it.

**One change model:** every write goes through a typed domain (`layout`, `terminals`, `agents`, `plugins`, `access`,
`rooms`, `settings`), which commits and emits a change with a sequence number. A client view's `hello` gets a snapshot
of what its principal may see plus the current sequence number, then the changes in order. A gap, a reconnect or a
refused backlog means a fresh snapshot, never a guessed repair. Plugin hosts subscribe the same way within their
grants.

**Wire (ADR 0007):** Rust `serde` types are the source of truth; TS types are generated (`specta` or `ts-rs`),
committed and guarded by a bytes test. One WebSocket per client view:
- request `{ id, method, params }` → `{ id, ok, result | error }`; every request is answered, a refusal included, each
  with a deadline;
- event `{ topic, seq, data }`;
- binary frame `[terminal id, chunk number, bytes]`, terminal output only.

Each connection's outgoing queue is capped: past it, terminal streams pause and resync; a single oversized message is
dropped and logged.

**Versions:** the daemon serves the web client and the Deno host library, so both always match it. `aloft` and a
Tauri shell connected to a remote daemon read the protocol version in `hello` and warn on a mismatch (`aloft hook`
stays silent).

**Deadlines:** `aloft` calls are capped (30 s for plugin commands, 2 s for hooks), and no wait is unbounded.

## 7. Repo, testing and docs

**Repo (monorepo):** a Cargo workspace (`daemon/`, `aloft/`, `protocol/`), a pnpm workspace (`client/`, `sdk/`,
`deno-host/`, `plugins/`), and `desktop/` (Tauri). Generated TS protocol types and the capability table are committed,
with byte-comparison tests.

**Fakes behind traits:** pty backend, process spawner, clock, keychain, notifier and file watcher each have one real
implementation and a fake. A fake `claude` and a fake `codex` emulate hooks, Stop blocks and resume.

**Test layers, cheapest first:**
1. Rust unit tests, with property and fuzz tests for terminal snapshots (a replayed snapshot equals the live grid),
   the send gate, and the permission table (random principals × methods × targets against the declared table).
2. Daemon integration tests, the main suite: a real daemon in-process with fake ptys and agents, driven by a test
   client over the real WebSocket.
3. e2e: Playwright against the web client served by a real daemon, in Chromium and WebKit (WebKit stands in for
   Tauri's WKWebView; `tauri-driver` has no macOS support), plus a Tauri smoke test on Linux.
4. Budgets in CI: idle daemon RSS, keystroke echo p99, terminal-flood cost, plugin host RSS. A regression fails the
   build.

**CI:** macOS and Linux for every layer from the first commit.

**Docs:** `docs/design/` (living documents, edited in place), `docs/decisions/` (numbered ADRs), and a short
`CLAUDE.md` (commands, repo layout, pointers, and only the rules that cannot be code).

## 8. Roadmap

Each step has a test it must pass before the next starts.

**Step 0: foundations (docs only).** This document, ADRs 0001–0009, and `docs/v1-invariants.md` (every v1 rule
mapped to keep, plugin, structural, drop or open). *Passes when* the owner has read them and no question is open.

**Step 1: protocol skeleton.** The `protocol` crate, TS generation with its bytes test, and the capability table
mechanism (a method without a capability does not compile). *Passes when* one method runs end to end (Rust →
generated TS → a typed call from a test client) and is refused for the wrong principal.

**Step 2: walking skeleton (a team run, four spikes in parallel).**
1. Terminal fidelity: snapshots from the Rust grid redrawn by xterm.js match live output for Claude's TUI, vim, htop
   and wide characters.
2. Typing in Tauri's WKWebView: IME, dead keys, Cmd shortcuts, latency close to Terminal.app.
3. Two clients and a guest on one terminal: reconnects, size ownership, a read-only guest refused.
4. Bench: idle daemon under 50 MB, keystroke echo p99 under 10 ms, recorded as CI budgets.

*Passes when* all four pass, or the decision a spike disproved is changed (for example, another grid library).

**Step 3: foundation runs, in order, each with its own short design and plan.**
1. Daemon core: store, permission layer (owner, devices, guests), terminals, WebSocket, a minimal web client with tabs.
2. Layout and desktop: zones, splits and tab groups, project windows, the Tauri shell, launchd and systemd services.
3. Plugin runtime: Deno host, manifest and capabilities, views and actions, `ctx`, versioned SDK serving, installs.
   The API freezes only after paper ports of Team, Inbox with Gmail, the editor with LSP, and the Reviewer.
4. Agents: adapter API, Claude and Codex adapters, send gate, `aloft hook`, skills.
5. Messaging and the Browser: rooms' core, the proxy Browser.
6. Remote: sign-in modes, the SSH and direct picker, packaging (dmg, deb, AppImage).

**Step 4: plugin runs.** Team, the Inbox family, the editor with Reviewer, Files and Annotate, then Speak and the
rest.

**Switching over:** once Step 4's must-haves run on agentloft, the owner moves daily work to it. cc-cockpit stays
installed until then and gets fixes only.
