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
