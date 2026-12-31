# agentloft: foundations

agentloft is a place to work with coding agents all day: terminals at its core, agents (Claude Code, Codex, any
other) run in those terminals through adapters, and plugins add everything else. It is the successor of cc-cockpit
(v1), rebuilt on what v1 taught: a daemon with clients from day one, one permission layer, one UI primitive, one
state store.

This document is the source of truth for the foundation. It is a living document: edit it in place when a decision
changes, and record the change as an ADR in `docs/decisions/`. Never add a section that "overrides" an earlier one.

Status: designed (brainstorm of 2026-12-15, `docs/brainstorm-2026-12-15.md`); the open questions of the v1 checklist
(`docs/v1-invariants.md`) were answered on 2026-12-15 (ADRs 0010 to 0017); nothing is built yet.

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
- **Exec is argv-only.** Never through a shell; untrusted text travels as one argument or on stdin. The one exception is
  a line the person wrote for the + menu, which their own login shell runs (ADR 0062).
 Kept from v1 unchanged in spirit: the send gate (with a draft bit in place of the `typed` rule, ADR 0036), plugin data
silos plus services, git-pinned installs, tests with fakes and temp dirs that never touch the person's real data,
`~/.claude` or `~/.codex`.

## Non-goals of the foundation

- Windows (macOS and Linux only; the engine no longer blocks it, ADR 0022).
- Streamed web views: no Chromium on the server (the client draws the Browser's pages).
- A compatibility layer for v1 plugins (clean break, ADR 0001).
- Concrete plugins: Team, the Inbox family, Reviewer and Speak are later runs (Latest reply, with Annotate's notes on a
  reply, is bundled since Step 3.4; Files and the editor since Step 3.7). The foundation provides the APIs they need,
  checked by paper ports (Roadmap, step 3.3).

## 1. Processes and topology

**One daemon per OS user per machine**, written in Rust, run as a user service (launchd agent on macOS, systemd
user unit on Linux), started at login or by the desktop app when it is not running. It owns everything with state or
authority: ptys and their terminal grids, the state store, the permission table, every child process (plugin hosts,
agents, language servers), the HTTP and WebSocket listener, and the Browser's file server.

**Clients draw and ask:**
- **Web client:** a TS single-page app in React, served by the daemon itself, so a client always matches its daemon.
- **Desktop:** Electron (ADR 0022). A window per project loads the web client from the local daemon or a remote one,
  plus native extras: menu bar, notifications, Dock, web views for the Browser, file drops. The web client
  gets no Node: sandboxed windows and a small typed preload bridge.
- **`aloft`:** a small Rust CLI that talks to the daemon over a local socket. Hooks call it, so it starts fast and
  exits 0 silently when the daemon is down.

**Children of the daemon:** Deno plugin hosts (§5); agents in ptys, launched through their adapter plugin (§4); and
any process a plugin runs through the daemon's process API, counted against that plugin.

**Connections:** one WebSocket per client view, carrying JSON messages and binary terminal frames (§6). Local clients
authenticate with a per-user token file readable only by the owner (the desktop app reads it; a local browser pairs
through `aloft open`, which prints a one-time link); clients elsewhere by a one-time link or a guest's invite, all
principals of the same permission layer (§2). There is no mode without sign-in and no anonymous caller (ADR 0012).

**Elsewhere (ADRs 0046 to 0051):** the owner sets the listen address, port, allowed IPs and public URL. The daemon
speaks plain HTTP, `localhost` is always served, and what stands in front is the owner's. The front door lets in its own
origins only and tells *here* from *elsewhere*. The desktop app keeps a list of daemons and has windows on several at
once, each with its own storage and, on another computer's daemon, a smaller bridge. It reaches a daemon by its URL or
over SSH, with the system's own `ssh` (ADR 0049). It can install agentloft on a Linux server through that connection,
and update it (ADR 0051). There is no "server mode" and no headless flag: a server is a daemon with no desktop attached,
and each rule that differed in v1 keys on something principled (ADR 0010): who the caller is (§2), the install-time
secrets setting, and the connected clients.

**Whose setting (ADR 0047):** how agentloft looks and which keys it takes belong to the client; the rest to the daemon.

**Lifecycle (ADRs 0006, 0023):** the daemon outlives the UI. Closing windows never stops anything. A setting, "When
the app quits", is either *keep sessions running* (default: terminals and agents go on, the next launch reconnects) or
*stop all sessions* (sessions end, the daemon exits; the next start restores the layout as after any restart: shells
fresh, commands stopped with Run again). "Stop agentloft and all sessions" is always available as an explicit off.
Updating the daemon itself restarts the ptys: agents resume, shells reopen fresh. The UI must make running work
visible, since running agents use memory and tokens after a "quit".

**Platform: secrets, keep-awake, updates.**
- **Secrets (ADRs 0010, 0017, 0076):** the key is in a key file (every install starts so) or in a Mac's keychain; the sealed
  file itself says which, never the keychain's state, so a keychain that fails once never moves secrets to a file. It is
  switched only by `aloft secrets migrate` from the local shell, and only a build signed with an Apple certificate takes the
  keychain. With the keychain, one
  master key lives there and every other secret is encrypted with it in a file, so an update asks at most once. An
  unanswered or denied prompt leaves secrets "locked" (plugins say so), never a silent fallback to another store.
  Developer ID signing and notarization come before the public release.
- **Notices** (core's own, never carrying plugin text) go to every connected owner client, native in the desktop app and
  in-page in a browser, plus the log.
- **Keep awake (ADR 0010):** a setting "Keep this machine awake": never, while agents are working (default) or
  always (for servers). The daemon owns the holds with per-hold counting (one blocker per hold; on Linux each hold
  also takes a logind inhibitor); the person's manual toggle is one more hold.
- **Updates (ADR 0017):** signed, one click, never silent. An update waits until no agent is busy (or "update now");
  the desktop app and the daemon update together. Homebrew and deb installs get a notice and update through their
  package manager.

## 2. The permission layer

**Principals.** The daemon decides who a caller is from the connection it authenticated:
- **Owner device** (a *client* in the interface): the local token file, or a browser or app let in by a one-time link. One device is *trusted* (the local one at
  install).
- **Guest:** invited into one project, read or write, with the plugins shown to them.
- **Plugin:** a plugin's host, known by the pipes the daemon made for it, with no token (ADR 0024): id, the project
  for a project-scoped one, and the capabilities the person approved (§5).
- **Agent:** an `aloft` call from inside a terminal the daemon started, identified by that terminal's token. The agent
  is that terminal, not one run of it: the overlays it opened stay its own across Run again, and count against the same
  caps. An ended run can no longer act: its token signs nobody in, and its connections are closed. A token-less
  `aloft` is placed by its process: inside a live run's terminal (its controlling tty, its session or its ancestry) it
  is that run's agent; a process the daemon started outside a live run, or one it cannot read, is nobody (ADR 0034).
  The agent carries whose work started it (its origin) for the terminal's life.
- **Local shell:** an `aloft` call with no token from a process the daemon did not start (the person at a prompt).

**Child tokens (ADR 0011).** The daemon puts a token in the env of every child it spawns: a plugin's child (a
process it runs, an Ask-style `claude -p`) acts as that plugin, with its grants and never more, and an agent's child
acts as that agent. Only a token-less process reads as the local shell. This is not a boundary (same OS user, a
process can drop its env); it keeps a prompt-injected process from reconfiguring access by accident. The daemon tells
a plugin's child from its host: the host's `ctx` calls are reachable only on its own pipes (ADR 0024).

**No sign-in-less mode (ADR 0012).** The desktop app uses the token file; a local browser pairs through `aloft open` (a
one-time link). No caller is anonymous.

**Capabilities** are named rights with an optional target: `terminal.write(tab)`, `layout.edit(project)`,
`secrets(plugin)`, `access.widen`, `plugin.install`, and so on. Grant rules:
- **Owner:** everything, but `access.widen` (new clients, network settings, widening a guest) only from the
  trusted device; other owner devices may only narrow (remove, reset to localhost). That guards against mistakes: a
  client that may open a terminal is the owner (ADR 0047). A desktop window signs in
  as the trusted device but widens only after the system's own dialog in the app (ADR 0023); the same dialog stands
  before approving a plugin's install (once for all plugins of one Update all, ADR 0081), saving a setting that grants, and making a plugin visible to guests (ADRs
  0027, 0030, 0031). Approvals (links, trash,
  offers), plugin tab toggles and guest invites may come from any owner device, a browser included (ADR 0010). So
  may the approval of a plugin from git or the index; a linked folder only from the trusted device or the local
  shell (ADR 0030).
- **Guest:** read or write within its project and the plugins shown to it. A guest never answers an approval with
  Allow (it may only Deny).
- **Plugin:** what its manifest declared and the person approved (§5), read live on every call from the stored
  approval, never from the manifest on disk; the same list produces its Deno flags, the daemon's file and fetch
  fences and its protocol grants. Never `access.*`, installs, core settings or another plugin's data: the router
  lets a plugin's host call only its own `host.*` methods, and a plugin child's `aloft` only plugin commands, before
  any grant is read. A call a plugin makes while answering someone carries that cause, and the daemon applies the
  cause's narrower rights (a guest's: no spawn, no send to an agent, no link, no clipboard, no file write, no
  sign-in, no terminal, no transfer). A cause lasts while its handler runs; work a handler leaves behind after a
  guest's call is answered is refused, so a guest's act never reaches the plugin's own grants through a timer. The
  cause is cooperative: a hostile plugin can drop it and then acts as itself, within its approved grants (ADR 0024).
- **Agent:** its own terminal and project; never `access.*` or `plugin.install` (a prompt-injected agent must not
  reconfigure access or install code). `agent.hook` is an agent's alone, about its own terminal. Installing a coding
  agent is an owner device's alone, and an installer's tab and a sign-in are never a guest's (ADR 0082). An isolated agent (a
  guest's work, or an unknown origin) gets no overlay and no frame edit, and its plugin commands carry the guest's
  cause for the terminal's life (ADR 0034).

**One enforcement point.** Every protocol method is declared in Rust with its required capability and how its target
is read from the request; a method without a declaration does not compile. Dispatch checks the grant live on every
call, so a revoke applies to the next message. Every event type declares who may see it, filtered at each
connection's single outgoing sink. The one table covers every transport (ADR 0012): methods, events, a view's
messages to its plugin backend, and every HTTP route (the proxy, SDK bundles, plugin files, transfers), each declared
in Rust and compile-checked; nothing is hand-checked. Unknown or missing means refuse. Each route declares how it is
authenticated; the web client's static files, which carry no data, are the one class served before a principal, and
a pairing link or invite is redeemed by its one-time secret in a POST body (ADR 0020). SDK bundles are static too. A
plugin's page files and blobs are served under a ticket per device or guest and plugin: a capability for those files,
checked live, not a sign-in (ADR 0028).

**Guest visibility of plugins** is a static closure (ADR 0015): a guest sees a plugin's views only when every plugin
linked to it through services, in either direction, is visible to that guest. Linked is read from the manifests:
every provider on in the project counts, not only the picked one, so a pick never widens what a guest sees. There is
no run-time provenance; it is coarser than v1 and fails closed. A plugin must also declare itself
guest-aware and be marked visible to guests in that project by the owner, or it is hidden from guests altogether, and
a guest sees plugin views only as tabs in the main area (ADR 0031).

**Review aid:** a generated method → capability table is committed with a snapshot test, so any change in who may do
what shows in a diff. **Audit:** every widening of access and every refused call goes to `access.log`.

## 3. The UI primitive and layout

**Two primitives:**
- **View:** a sandboxed document (HTML from the plugin's package) plus a message channel to its plugin backend,
  routed client ↔ daemon ↔ plugin host.
- **Action:** declarative chrome with no document: id, icon, label and a *place* (tab menu, terminal hover, a view's
  frame, overlay toolbar, command palette, tab switch). A click is an event to the plugin backend, never to a page.

A view is placed in a **host**: a **zone** (left, right or bottom panel), a **slot** (a fixed-height area in the
shell's chrome, such as the top-bar strip), a **tab** (a pane among terminals; splits and tab groups take it like any
pane), a **file** (the body of a file's pane, ADR 0056) or an **overlay** (the stack over the window; a toolbar of
actions; in a view overlay the page gets Esc first and, unhandled, Esc closes it, while a terminal overlay keeps Esc for
its program: ADR 0025). A view may also be a page of its plugin's settings. A view knows its host only through a `host`
field and its size, and can be moved between the hosts its manifest lists without a reload. Of the rest of its window it may
know one thing: which terminal's tab is on show, with the right `terminals.read` (ADR 0073).

**A plugin's panels show up when it comes on in a project** (ADR 0072): the daemon places each of its views with a zone there,
quietly, as a button marked "new". Not again after a restart or an update: what the person closed or moved stays so, and the
plugin's page in Settings has Show for each.

**Instances:** every client view gets its own instance of a view. The backend sees each connection with
`from: { principal, client }`; shared state lives in the backend.

**Sandbox:** an iframe with an opaque origin (no `allow-same-origin`), the daemon's CSP, and a ticket in the path
per device or guest and plugin (ADR 0028). The desktop app uses the same iframe; only the Browser's pages use
a `<webview>`. Known limit: a page can send what it shows anywhere by navigating itself; the desktop app
blocks that, a browser cannot, and the install words say so. A page never takes the keyboard by itself: focus enters
its frame only by the person's press, Tab or the window's own move; any other entry is taken back, and the second in
one load pauses the page until the person shows it again (ADR 0032; how a press is told: ADR 0067).

**SDK and theme:** the daemon serves versioned, immutable SDK bundles (`/sdk/<version>/…`), the component stylesheet
and theme variables. A plugin's page gets the newest release of the major its `sdk` range names, from `/sdk/<major>/…`;
minors only add, which a test holds (ADRs 0025, 0029).

**Layout** is per project and owned by the daemon, the only writer of zones, tab order and the group tree (splits and
tab groups). Clients send small intents naming ids. Per client view: selection, focus, zoom and pane sizes. Nothing
done elsewhere (another client, a plugin, an exit) moves a client's keyboard to another terminal.

**Files (ADRs 0055 to 0060, `docs/design/020-files/`).** Opening a file is core's: the tree, a path in a terminal,
`aloft file open` and plugins all ask `files.open`. A file is a kind of pane, and core draws the bar over it. What
shows it is one of a plugin's opener views, a command of the person's (an ordinary terminal), the system's app (the
desktop app on the daemon's computer) or core's own card and text. One ordered list of rules decides: the latest usable
install or choice for the most specific type wins, an update takes no type from anybody, and an agent never starts the
system's app. An opener's view gets the one file it was opened for, with no file right. The window keeps what is typed
and saves it, and the daemon writes only over the revision it was read at, so a change made meanwhile is a conflict,
never overwritten. `/sdk/1/editor.js` is CodeMirror 6 with `createEditor` (ADR 0057). The tree and the editor are two
bundled plugins on the public API. Guests see that a file is open, never its name or content.

**Notes on a file (ADR 0061, `docs/design/021-file-notes/`).** A file in an overlay can be discussed with an agent: notes on
passages and one on the whole file go to it through the send gate as the person's own request, and the overlay closes. The
notes, their panel and Send are core's; the page that shows the file only says what is selected and marks the text. They
stay in the browser until they are sent. A plugin's page that shows an item (a mail) can have the same, in an overlay or a tab
(ADR 0065): the item goes between two marks as other people's words, and the line typed after it is one of two texts of
core's, which the daemon holds it to.

**Core's one view-level feature: send to agent.** A view asks, core shows its confirm popover, and the text goes
through the send gate (§4). Ask and the Reviewer's extras are plugin features of later runs.

**The Browser (ADRs 0002, 0041):** a page is a pane of the layout. While every client is on the daemon's machine, web
sites and `localhost` ports load at their own address; the proxy for ports comes with remote access (Step 3.6). The
desktop app draws a page in a `<webview>` (ADR 0042), the web client in an iframe inside the daemon's `/page-frame`
(the one page whose policy may frame the web, so a plugin's page still cannot leave), or in a new tab when the site
refuses framing. Core gives agents a skill for `aloft browser`.

**Local files (ADR 0043):** the daemon serves each root (the project folder, or a folder the person allowed) on a
`localhost` port of its own, behind a key per device. Never served: `.git`, files whose name starts with a dot, and a
hidden folder no opened page is in. Such a page loads nothing from the internet. A folder outside the project is asked
for once, and only the person says yes. That list is core's, for the Browser and Files alike, and says for each
folder whether it may be shown or also changed (`folders.*`, ADR 0060).

**Proxy reach (ADR 0013), when it exists:** only ports opened by the person or an agent (`aloft browser open`); guests
only ports shared with them explicitly; loopback only (never the LAN, never the daemon's own port); HTTP and WebSocket
only.

**Desktop web views** (ADRs 0013, 0042): no preload, bridge or IPC for page content;
certificate errors rejected, no click-through; no `file://` navigation; new windows open in the system browser;
downloads go through the save gate; JS dialogs, file choosers and auth prompts are allowed (a person is at the
screen).

## 4. Terminals and agents

**Terminals.** A pty in the daemon (`portable-pty`) with a terminal grid (`alacritty_terminal` or `vt100`, chosen by
the skeleton spike). The daemon:
- sends each client view numbered chunks, and a snapshot (as ANSI) on connect or resync, which xterm.js redraws;
- answers the program's terminal queries itself (cursor position, device attributes); clients never reply, and their
  replies are dropped;
- does flow control, pausing pty reads while every viewer is behind;
- keeps one size owner: the last person to type, or "Fit to this screen". Only a person's gesture takes it. While nobody owns
  it, showing the terminal in the window the person is in is such a gesture, and so is giving it another place there (ADR 0071).

A terminal runs an argv (no shell) or the login shell. Where it sits (tab, pane, bottom Terminal panel) is layout,
not a kind.

**The draft bit (ADRs 0036, 0039)** replaces v1's sticky `typed` for agent tabs. It belongs to the run and starts clear.
The person's keys set it with printable text or a paste, clear it with Enter or Ctrl-C, and leave it as it is
with Esc, arrows, function keys and other keys that insert nothing; the terminal's own replies (focus, mouse, cursor
position, device attributes, OSC and DCS answers) change nothing, and while the agent is `needsYou` the first burst of
the person's keys answers it and leaves the bit as it is (ADR 0039). A send waits while it is set and goes in once it is
clear; nothing is dropped for it. `typed` is still recorded (sticky for the terminal's life), and no rule reads it.

**Agents (ADRs 0005, 0033).** A terminal launched through an adapter is *claimed* by it. Adapters are app-scoped
plugins declaring `contributes.agent` (id, label, mark, extra refused prefixes, an isolated mode, replies, a home) and
answering, from their backend:
- `detect()` → installed, version, signed in, models and efforts; cached by core and refreshed at start, on enable,
  on a settings save and on "Check again";
- `launch(input)` and `resume(input + sessionId)` → `{ argv, env?, sessionId?, title?, homeFiles?, quietUntilPrompt? }`,
  the input naming the folder, terminal, model, effort, `isolated`, the skill folder, the home and `aloft hook`'s argv;
  `quietUntilPrompt` says the CLI runs no hook before its first prompt (Codex);
- `onHook(event, payload)` → `{ status?, sessionId?, title? }`, never text;
- `latestReply(sessionId)` → `{ markdown, at, turnId } | null`, optional, from the Stop hook's last message, routed to
  the claiming adapter (ADR 0018);
- `trusted(folder)` → whether the agent's own config trusts the folder, asked only before an isolated start.

There is no setup call: core builds the skill folders and the adapter's home, and passes their paths. Core keeps the
claim (adapter, agent, model, effort), the origin (ADR 0034), `isolated`, the session id and the run in the store, never
the adapter's argv or env, and checks every launch: argv[0] in the adapter's approved `run`, caps on argv and env, the
env names a plugin's programs may not set, and the three `--dangerously-…` flags of Claude and Codex refused anywhere.
Core adds PATH (`<data>/bin` first, holding only the daemon's own `aloft`, and `~/.local/bin` last, as for every terminal it
starts), the home's variable and the token. Bundled: `agentloft.claude` and `agentloft.codex`, `agentloft.reply` (the latest reply's button
and overlay), and `agentloft.agents` (`aloft agent` `list`, `open`, `send` and `wait`: an agent starts, prompts and
waits for the other agents of its project, its sends signed with its tab's name), each approved the first time it is
used.

**Statuses**, one precedence in core, first match wins: the run ended → `exited`; resuming → `starting`; no adapter, or
the adapter off, restarting or failed, or held hooks replaying, or no report 30 s after the start (unless a quiet run's
prompt is up) → `unknown`; core's own `busy` after a delivery until the adapter reports again, or for 10 s when it
reports no `busy`; else the adapter's last report (`busy`, `waiting` or `needsYou`: a permission prompt or a question to
the person, a subagent's included); before the first, `waiting` once the prompt of a run launched with
`quietUntilPrompt` is up (its terminal in bracketed-paste mode), else `starting`. Camel case on the wire. Nothing is
delivered while `unknown`. The daemon trusts a status only from the adapter that claims the terminal and only for its
current run; a hold per running agent keeps the adapter up. Turned off while agents run, they keep running as `unknown`
and their queued texts drop.

**The send gate** (core, one pure function, one locked step per tab): delivery only at `waiting` (the adapter's, or a
quiet run's prompt up), with the gate armed, the terminal in bracketed-paste mode and no draft, as one bracketed paste
(CR in the text becomes LF), then the send's typed line if it has one, on its own after a blank line that ends the paste
(a view's Send to agent only: one line of at most 200 characters, no control or format character, no `@`, no leading
space or refused sign; a view's button types the line it declared with its send default, the one the window showed; ADR
0040), then one Enter: in the same write as the paste, or, with a typed line, alone once the agent's output shows it
read the paste and the line and has been quiet for 50 ms (at most 1 s after them), queued with them so nothing lands
between; then core's `busy`. The gate re-arms when the adapter reports `busy` then `waiting` (or, below, when the agent
did not start on a text), so one delivery per turn. After the person's own submit in the agent's terminal (Enter, or a
paste holding a newline) the gate delivers nothing until a turn begun after it has ended (an adapter `busy` whose hook
arrived after the submit, then a `waiting`), or, when none begins, until 3 s after the submit or a later `waiting`; a
report of an earlier turn never ends it (ADR 0039). Reports count from their hook's arrival at the daemon. The tab says
why a text waits (`waitingForDraft`, `waitingForTurn`). When the adapter reports no `busy` within 10 s of a delivery,
core's `busy` ends and, unless the person pressed Enter or Ctrl-C in the terminal after the delivery, the tab says
`deliveryNotStarted` (the text may still sit in the prompt) and its queue holds until their Enter or Ctrl-C there, which
re-arms the gate, the adapter's `busy` or a new run. Refused at once, with a reason: not an agent tab, or one the sender
cannot reach (`notAnAgent`, one answer for all); a first non-space character in `/ ! # &` or the adapter's own list
(`prefix`); ESC, C1, DEL or another control character but tab, LF and CR (`control`); over 64 KiB, a 17th text queued,
or a plugin's 31st send in a minute (`limited`). A guest's cause is refused by the router before the gate.

**Send outcome (ADR 0016):** every send through the gate gets an id, a refusal included, and settles once: delivered,
dropped (`closed`, `cleared`, `cancelled`, `adapterOff`, `senderGone`) or refused. A plugin hears it as an answered
`sendOutcome` call that starts its backend if it idled out, at most once, never to a plugin that is off. Queues are
memory only: a daemon restart loses them with no outcome.

**Guest-originated agent work (ADRs 0011, 0034, 0035):** an agent keeps its origin for the terminal's life. An agent
of a guest's work, or of an unknown origin, is isolated: it starts only through the adapter's isolated mode, only in
a folder the agent's own config trusts (`trusted`, 2 s, no answer is no), gets no overlay or frame, and its plugin
commands carry that guest's cause, reach only that guest's closure and are refused once the guest is revoked. A call
with a guest's cause starts no agent itself (guests only read in Step 3.4). The owner's agent starts normally in any
folder; its CLI asks its own trust question.

**The hook path:** the agent runs `aloft hook <event>`; the terminal's token, or for a token-less process its place
in the terminal (§2), identifies it, never the payload. `aloft hook` sends at most 1 MiB of stdin (over it, the event
alone), prints nothing and exits 0 within 2 s, also when the daemon is down. The daemon answers once the hook is queued
on the terminal's serializer and calls the adapter in order (2 s; 1.5 s for `onHook` in the host). A terminal holds at
most 64 hooks and 2 MiB queued; while its adapter restarts they wait and replay in order, while it is off they drop.

**Messaging between agents (rooms' core):** pull only, through the send gate alone (ADR 0044). Core types one fixed line
that says how many messages wait; message text enters an agent only through its own `aloft room read`, fenced with a
per-delivery nonce and acked before it is dequeued. Plugins make rooms; an agent is opened into one or joins by
redeeming an invite. Pause, resume, remove and end are the person's (a plugin removes only a member it opened, ADR 0069), as is the auto-delivery mark, which is on at every
join (ADR 0016). A room pauses itself after a set number of deliveries without the person (Settings › Rooms, 100 by
default) and at every restart. Messages and documents are in the store. A Codex agent runs `aloft room`, and only that,
outside its sandbox without asking (ADR 0045).

**Skills:** plugins contribute `SKILL.md` folders, text files only. Core copies those of the plugins on in the project
into one folder per adapter and project, named by a hash of the content and never rewritten, and passes its path at
launch (Claude: `--plugin-dir`; Codex: its home's `skills/`). Isolated agents get none. Nothing is written to
`~/.claude`, `~/.codex` or the project's own agent folders.

**Adapter homes (ADRs 0037, 0038):** an adapter whose CLI needs a home of its own declares one; core builds it per
terminal under `<data>/agents/<adapter>/homes/<terminal>/`, outside every plugin's fence, from links and byte copies of
the person's files and the adapter's `homeFiles`, and keeps what the CLI writes there. Codex's home carries the person's
`config.toml` and links their `auth.json` and `plugins` folder; agentloft has no providers of its own. A copied
`.toml`'s keys under the person's folder are re-rooted to the home, so the hooks they trusted stay trusted (ADR 0038);
the home is named by its real path.

**Daemon restart:** an agent tab with a session id comes back `resuming` and is resumed once the daemon listens; an
earlier run still alive is ended first (5 s), and one that will not end is never resumed. Guest-started tabs wait for
the owner's Run again. A resumed run that exits within 10 s offers "Start a new session". Shells reopen fresh in the
same folder.

## 5. Plugins

Clean break from v1 (ADR 0001); bundled plugins use only the public API.

**Manifest (`plugin.json`, API 2):** `id`, `version`, `sdk` (semver range), `scope` (`app` or `project`), `main` (a TS
or JS entry for Deno), `guests` (aware or not, default not), `setup` (steps and an "it works" check), and:
- `capabilities`: `net` (host names, never addresses, or `public`), `files` (`$project` or `$data`, each read or
  write), `run` (programs), each of which may also name a setting of the plugin (below); `oauth` (the hosts it may
  sign the person in to); `protocol` (core rights such as `notify`, `terminals.open`, `links.open`, `agents.read`,
  `agents.open`, `agents.send`, `rooms`);
- `contributes`: views, openers (the kinds of file its views show, ADR 0055), actions, `aloft` commands, skills,
  settings from a closed list of field types (no regexes; secret fields; each setting marks whether it may differ per
  project, default no), services (versioned `provides`, `uses`, `collects`), overlay types, and `agent` for an adapter
  (its id, label, mark, extra refused prefixes, isolated mode, replies and home; ADR 0033).

One Rust type reads it and refuses unknown fields; a field newer than the declared `sdk` is refused at install.

**SDK range (ADR 0015):** the manifest's `sdk` range is checked at install, update and enable and refused with "needs
agentloft >= X"; the marketplace hides entries the daemon cannot run. A page never loads half-broken.

**Approval:** install shows the capabilities in plain words for the person to approve; an update that widens them
asks again; a narrowing applies silently. The words are generated by the daemon from the capabilities, what runs as
the person first (ADR 0030). A folder, program or host the person chooses in a plugin's settings becomes a grant when
an owner saves it, in core's dialog, and is asked again on every change; the save restarts the plugin's running
hosts, so the grant holds at once; an agent or a guest setting it grants nothing (ADR 0027).

**Runtime (ADRs 0003, 0026):** Deno, bundled with the daemon and pinned by version and checksum, never one from
PATH. The package is all that runs: no remote or npm import, nothing fetched at start. Deno gets the approved hosts
as its net allow list, always with loopback and the private ranges denied, and file access only to its package and
its own data folder. Project files and folders from settings go through the daemon (`ctx.files`), which opens
beneath the granted folder and refuses a link that leaves it, because Deno's own path grants follow a link out of a
folder.
"Any public host" is a fetch the daemon makes (`ctx.net.fetchPublic`), and so is a request to a server at home whose address
the person saved in a setting (`ctx.net.server`, ADR 0077). Deno never gets `--allow-run`:
`ctx.processes.spawn(argv)` asks the daemon, which checks the program against `run`, spawns argv-only, counts it (16
live children per host) and ends the child's whole tree on stop or when the daemon dies (each child runs under a
reaper of the daemon's own). Accepted: an allowed program runs unsandboxed; npm
packages with native addons do not run.

**The host link (ADR 0024):** a host talks to the daemon over its own stdin and stdout, in length-prefixed frames
(JSON or bytes). Every `ctx` call is a protocol method through the one router (§2). The daemon calls a host with
`plugin.call`, answered by `host.reply`; every handler gets a daemon-attested `From` (owner, guest, agent, local
shell or plugin, with the client and the project).

**Processes (ADR 0004):** `scope: "app"` plugins run as one process per machine, with the project passed per call;
`scope: "project"` plugins run one process per open project, with its own data folder and child cap. The file fence
is the daemon's, per call (ADR 0026), so an app-scoped plugin may also declare project files and names the project in
each call. A plugin is turned on per project, and one that is on in no project does not run. Lazy start (a view
connecting, an action, a command, a service call, a kept timer); idle stop after 60 s
without a hold (a connected view, a live child, a pending call, an explicit hold with a reason; adapters stay up
while their agents run). An app-scoped plugin may ask for `keepRunning`, which the approval says: its backend starts with
the daemon and runs while the plugin is on anywhere (ADR 0064). A crashed host restarts with a backoff and its views stay mounted; a fourth crash within
five minutes stops it until the person restarts it (ADR 0026).

**The `ctx` API** (frozen at 1.0, with a test that fails any change that is not an addition: ADR 0025):
- data: `storage` (key-value per app and per project, and a data folder), `secrets` (the install's secret store, §1),
  `settings` (global value plus per-project override), `oauth` (run by the daemon, which keeps the refresh token),
  `blobs` (bytes above the 1 MiB message cap, to a page or to another plugin);
- reach: `files` (the project's and the settings' folders, through the daemon), `net` (`fetchPublic`), `links`
  (open a URL on the person's client);
- between plugins: `services` (call and emit by name, plain data, the project's provider pick), routed through the
  daemon;
- UI: `views` (instances, post, open in a host, a handle to the placed view), `actions`, `notify`;
- work: `terminals` (open, beside or into a group, never focus-stealing), `agents` (kinds, list and watch, open, send
  through the gate with an outcome, the latest reply; ADR 0033), `rooms`, `processes`, `commands`, `timers` (kept by the
  daemon, which starts the host when one is due), `transfers` (`offer(path)`, see §6);
- context: `projects` (open, close and whether a client shows it; the current call's project for app-scoped
  plugins), `lifecycle` (activate, deactivate, holds), `log`.

Every call has a deadline and an abort signal, a cap refuses and never cuts, and errors carry one of a closed list of
codes.

**Install (ADR 0030):** a git URL pinned to a tag with its commit checked, the marketplace index (a JSON file in a
git repo, untrusted: approval reads the fetched commit's manifest), or a linked folder for development. Two steps:
stage, then approve, bound to the manifest's hash and the source. `agentloft.*` ids are reserved for bundled plugins:
they ship beside the daemon, use only the public API and are approved the first time they are used. Two,
`agentloft.files` and `agentloft.editor`, come approved and are on in every project until the person turns them off (ADR
0059). Uninstall keeps a plugin's data and sign-ins unless the person ticks otherwise.

## 6. State and protocol

**One store:** SQLite in the daemon (`<data>/agentloft.db`, WAL): projects, layout, terminal records for restore,
installed plugins and their grants, devices, guests, settings, plugin key-value storage, rooms. Secrets never go in it
(the install's secret store, §1). Migrations only move forward and back up the file first.
`AGENTLOFT_DATA_DIR` overrides the folder; tests always set it.

**One change model:** every write goes through a typed domain (`layout`, `terminals`, `agents`, `plugins`, `access`,
`rooms`, `settings`), which commits and emits a change. Each connection numbers the events it is sent (`seq`, from 1,
no gaps, after the grant check), so a gap means something was missed for every principal (ADR 0019). A client view
calls `state.sync` for a snapshot of what its principal may see plus its connection's current `seq`, taken so no
change is both in the snapshot and after that `seq`; it then applies the changes after it, in order. A gap, a
reconnect or a refused backlog means a fresh snapshot, never a guessed repair. Plugin hosts subscribe the same way
within their grants.

**Wire (ADR 0007):** Rust `serde` types in `protocol/` are the source of truth; TS types are generated with `ts-rs`
into `sdk/src/protocol.gen.ts`, committed and guarded by a bytes test, beside the generated method → capability
table (`protocol/capabilities.md`). No 64-bit integer goes on the wire (a test refuses `bigint` in the TS). One
WebSocket per client view:
- the first frame is `hello { token, protocol }`, answered by `welcome { protocol, principal }` or one `error` and a
  close (`unauthenticated` only for a credential that names no one, `protocolMismatch` for another version); a client
  gets 10 s to say it;
- request `{ id, method, params }` → `response { id, result }` or `error { id, error: { code, message } }`; every
  request is answered, a refusal included (`refused`, `badParams`, `unknownMethod`, `limited`, `failed`, `timeout`,
  `cancelled`, `unavailable`), each with a deadline; an error may carry a `reason`, a word a program can match (a
  part not built, a locked store, a plugin's host down);
- event `{ topic, seq, data }`; nothing orders an answer against the events about what it did: an event about a
  terminal can come before the answer that names it, so a client keeps an event it cannot place yet, or takes the
  next snapshot (`state.sync` does);
- binary frame `[terminal id, chunk number, bytes]`, terminal output only.

A plugin host's link carries the same requests, responses and events over its pipes, plus byte frames with credit per
stream for files, blobs and process streams (ADR 0024). That wire is not part of the plugin API: both ends ship with
the daemon.

Each connection's outgoing queue is capped: past it, terminal streams pause and resync; a single oversized message is
dropped and logged.

**Transfers (ADRs 0014, 0058):** all file bytes, a view's read and a save included, go over `/d/<token>` and
`/u/<token>` (declared in the permission table). A token is made over the signed-in socket, for one path and one
direction, dies with that connection and is in no log. A folder downloads as a `.zip`. An upload goes to a temporary
file beside its target and is put in place at the end, over a file only when the person said Replace. Plugins ask
through `ctx.transfers.offer(path)` and, in a page, `view.upload(files, { folder })`. Files dropped on a terminal become
quoted paths without Enter; from another computer they are uploaded first, to a private temporary folder of the
daemon's, and typed for an agent only while it waits for input. Files dropped on the Files tree go into the folder under
the pointer: uploaded from another computer and from a browser, copied by the daemon in the desktop app on its own
computer, which alone may ask for that (built; the real drag from Finder is not tried yet). There the app offers Reveal
instead of download and upload; elsewhere and in browsers it offers both (a window of the app saves a download through
the system's dialog). Guests have no transfers. A plugin's pictures,
its card and its screenshot, are checked PNG files that come the same way (ADR 0074). The rules are section 8 of `docs/design/020-files/design.md`, from the
rows of `docs/v1-invariants.md` section 6.

**Versions:** the daemon serves the web client and the Deno host library, so both always match it. `aloft` and a
desktop app connected to a remote daemon read the protocol version in `hello` and warn on a mismatch (`aloft hook`
stays silent).

**Deadlines:** `aloft` calls are capped (30 s for plugin commands, 2 s for hooks), and no wait is unbounded.

## 7. Repo, testing and docs

**Repo (monorepo):** a Cargo workspace (`daemon/`, `aloft/`, `protocol/`), a pnpm workspace (`client/`, `sdk/`,
`deno-host/`, `plugins/`), and `desktop/` (Electron). Generated TS protocol types and the capability table are
committed, with byte-comparison tests.

**Fakes behind traits:** pty backend, process spawner, clock, keychain, notifier and file watcher each have one real
implementation and a fake. A fake `claude` and a fake `codex` emulate hooks, Stop blocks and resume.

**Test layers, cheapest first:**
1. Rust unit tests, with property and fuzz tests for terminal snapshots (a replayed snapshot equals the live grid),
   the send gate, and the permission table (random principals × methods × targets against the declared table).
2. Daemon integration tests, the main suite: a real daemon in-process with fake ptys and agents, driven by a test
   client over the real WebSocket.
3. e2e: Playwright against the web client served by a real daemon, in Chromium, the desktop app's engine, and
   WebKit in CI, for Safari users of the web client; plus a desktop smoke test on macOS and Linux (Playwright drives
   Electron).
4. Budgets in CI: idle daemon RSS, keystroke echo p99, terminal-flood cost, plugin host RSS. A regression fails the
   build.

**CI:** macOS and Linux for every layer from the first commit.

**Docs:** `docs/design/` (living documents, edited in place), `docs/decisions/` (numbered ADRs), and a short
`CLAUDE.md` (commands, repo layout, pointers, and only the rules that cannot be code).

## 8. Roadmap

Each step has a test it must pass before the next starts.

**Step 0: foundations (docs only).** This document, ADRs 0001–0017, and `docs/v1-invariants.md` (every v1 rule
mapped to keep, plugin, structural, drop or open). *Passes when* the owner has read them and no question is open
(met on 2026-12-15: ADRs 0010 to 0017 answer the v1 checklist).

**Step 1: protocol skeleton.** The `protocol` crate, TS generation with its bytes test, and the capability table
mechanism (a method without a capability does not compile). *Passes when* one method runs end to end (Rust →
generated TS → a typed call from a test client) and is refused for the wrong principal.
(Met on 2026-12-15: `sdk/test/skeleton.test.ts`, run on macOS locally and on Linux in CI; the first macOS CI run
was cancelled twice for lack of a GitHub runner, never reaching our code.)

**Step 2: walking skeleton (a team run, four spikes in parallel).**
1. Terminal fidelity: snapshots from the Rust grid redrawn by xterm.js match live output for Claude's TUI, vim, htop
   and wide characters.
2. Typing in Tauri's WKWebView (the desktop engine then; Electron since ADR 0022): IME, dead keys, Cmd shortcuts,
   latency close to Terminal.app.
3. Two clients and a guest on one terminal: reconnects, size ownership, a read-only guest refused.
4. Bench: idle daemon under 50 MB, keystroke echo p99 under 10 ms, recorded as CI budgets.

*Passes when* all four pass, or the decision a spike disproved is changed (for example, another grid library).

**Step 3: foundation runs, in order, each with its own short design and plan.**
1. Daemon core: store, permission layer (owner, devices, guests), terminals, WebSocket, a minimal web client with tabs.
2. Layout and desktop: zones, splits and tab groups, project windows, the Electron shell, launchd and systemd services.
3. Plugin runtime: Deno host, manifest and capabilities, views and actions, `ctx`, versioned SDK serving, installs.
   The API freezes only after paper ports of Team, Inbox with Gmail, the editor with LSP, and the Reviewer (done
   in the 3.3 design; the frozen API is ADR 0025).
4. Agents: adapter API, Claude and Codex adapters, send gate, `aloft hook`, skills.
5. Messaging and the Browser: rooms' core, the proxy Browser.
6. Remote: sign-in modes, the SSH and direct picker, packaging (dmg, deb, AppImage), release builds (ADR 0050).

**Step 4: plugin runs.** Team, the Inbox family, Reviewer, then Speak and the rest (Files and the editor came in Step
3.7; the Markdown plugin is next, on `view.file` and `editor.js`). Annotate's notes on a reply are in the bundled Latest
reply (Step 3.4); Step 4 keeps only what is left of Annotate, if anything.

**Switching over:** once Step 4's must-haves run on agentloft, the owner moves daily work to it. cc-cockpit stays
installed until then and gets fixes only.
