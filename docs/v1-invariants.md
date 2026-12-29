# v1 invariants: what cc-cockpit learned, mapped onto agentloft

cc-cockpit (v1) collected its rules the hard way: an incident, a review finding or a threat each time, written down in
its `CLAUDE.md` ("Implementation patterns", "Conventions") and in the decision lists of its design docs. agentloft (v2)
is a clean break, so none of that code carries over, but most of the reasons do. This file lists every such rule once and
says what v2 does with it.

**How to use it.** Before freezing a v2 design section, walk its area here: every row must be either covered by that
section (Keep), made impossible by its shape (Becomes structural), deliberately gone (Drop), or answered (Open, listed at
the end). When a v2 section answers an Open row, change the row's verdict and point at the section. Add a row when v2 hits
a new incident; never delete a row, mark it Drop with the reason.

**Verdicts.**
- **Keep (core)**: the rule holds in v2 and the daemon or a core client must enforce it.
- **Keep (plugin: name)**: the rule holds, inside the plugin (or adapter) that takes over the feature.
- **Becomes structural**: v2's shape makes the rule impossible to break; the cell says which mechanism.
- **Drop**: the mechanism or threat is gone in v2; the cell says why.
- **Open**: v2's design is silent or in tension; needs a decision.

**Sources.** v1: `cc-cockpit/CLAUDE.md` and the decisions in `docs/design*.md` (guests' D-1 to D-35 are cited as
"guests D-n"). v2: `docs/brainstorm-2026-12-15.md` (cited "Brainstorm #n") and the validated design summary (sections
§1 Processes and topology, §2 Permission layer, §3 UI primitive and layout, §4 Terminals and agents, §5 Plugins, §6
State and protocol, §7 Repo, testing and docs; not yet written to files). Where they disagree the summary wins: it says
plugins get **no** `--allow-run` (processes only through the daemon), while Brainstorm #3 still accepts `--allow-run` of a
broad binary as an escape. The brainstorm file is stale on that point.

Wording: "main" is v1's Electron main process (v2: the daemon), "a view" is one screen showing a project window (v2: one
client view), "the person" is the owner at their own device.

## 1. Terminals and the send gate

| Rule (v1) | Why | v2 | Where in v2 |
|---|---|---|---|
| Text is delivered to an agent only while it is *waiting for input*; idle is not sendable | A keystroke at the wrong moment could answer a permission prompt | **Keep (core)** | §4 send gate |
| Never type into a Claude session unless its status is *waiting for input* (Conventions) | Same: a stray key answers a permission dialog | **Keep (core)**; v2 trusts an adapter's status only for terminals that adapter launched | §4, Brainstorm #5 |
| Delivery is a bracketed paste plus Enter, with paste markers stripped from the text | An embedded end-of-paste marker would let text break out and run as typed keys | **Keep (core)**, stricter: a text holding ESC (so any paste marker), C1, DEL or another control character but tab, LF and CR is refused (`control`), never stripped; delivery also needs the terminal's bracketed-paste mode on | §4 send gate, ADR 0033 |
| Text starting with `/`, `!`, `#` or `&` is refused | It would run a slash command, a shell command, a memory write or a background task instead of being a message | **Keep (core)**; each adapter must name its agent's prefixes (Codex has its own) | §4 send gate, adapters |
| Texts are queued while the agent is busy, one delivery per Stop | No pile of pastes inside one turn; a loop needs a Stop per step | **Keep (core)** | §4 send gate |
| `typed` is set only from the person's own input, never from terminal reports (focus, cursor, size replies) | A view's automatic query replies would mark every tab typed and lock plugins out for nothing | **Keep (core)** for the draft bit that replaces `typed` on agent tabs: only the person's keys set or clear it, and not their answer to the agent's `needsYou` (its first burst of keys, ADR 0039); the terminal's replies (focus, mouse, cursor position, device attributes, OSC and DCS answers) change nothing, also split across reads | §4 draft bit, ADR 0036 |
| A view's own terminal query replies are stripped from its input while several views are attached | Browsers answer terminal queries too; their replies are not the person typing and would reach the program twice | **Keep (core)**; the daemon answers queries, clients' replies are dropped | §4 terminals |
| `typed` is sticky for the tab's life | A draft half-typed then left must not be overwritten by a plugin paste later | **Drop**: one key would end every plugin's sends to an agent for good. The draft bit protects the half-typed line itself: set by text or a paste, cleared by Enter or Ctrl-C, per run. `typed` is still recorded, and no rule reads it | §4 draft bit, ADR 0036 |
| The daemon, not the plugin, enforces typed: a plugin send to a typed tab is rejected and its queued plugin texts dropped | A plugin cannot be trusted to check before sending | **Keep (core)** for the draft: the gate checks it and writes the paste under the viewers lock in one step; a send waits while it is set and goes in once the line is empty, never rejected or dropped for it (`TabAgent.why = waitingForDraft`) | §4 send gate, ADR 0036 |
| Only plugin-origin queued texts are dropped; the person's own (core Discuss) still go | The person's send reaching their own typed tab is intended | **Drop**: nothing is dropped for typing; every sender's text, the person's own included, waits for an empty prompt line | §4 send gate, ADR 0036 |
| A write guest's typing sets `typed` (guests D-3) | typed protects any human typing from a plugin paste | **Keep (core)** for the draft bit: any person's keys, owner or write guest, set it (write guests are not built yet) | §4 draft bit, §2 guest, ADR 0036 |
| One headless terminal owner per pty handles flow control and answers the program's queries; no second consumer of pty data, no reply path around it | A second consumer would break flow control and answer queries twice | **Keep (core)**; the daemon owns ptys and grids, keep it to one consumer inside it | §4 terminals |
| Every view, the desktop included, gets numbered chunks and snapshots and resyncs from them | A view that missed bytes shows a corrupt screen forever | **Keep (core)** | §4 chunk numbering, §6 |
| Binary frames carry only what they are for; the gateway closes a client that sends unexpected binary | Binary input is an unchecked path into the daemon | **Keep (core)**: binary frames only for terminal bytes | §6 protocol |
| Terminal size has one owner (last typer or "Fit to this screen"); only a person's gesture takes it; a refocus or a page shown again takes nothing until the first key or press there | Two screens would fight over the size and reflow each other's terminals | **Keep (core)**; while nobody owns it, showing the tab in the window the person is in is their gesture too, but not a refocus or a reconnect | §4 size owner, ADR 0070 |
| When the size owner's view hides or drops, the automatic fallback returns to that view or its device's reconnect within a grace period unless someone took it meanwhile | A brief reconnect would hand the size to another screen and reflow everything | **Keep (core)** | §4 size owner |
| A tab with no pty refits on the daemon | Nobody else will resize it | **Keep (core)** | §4 |
| A new terminal no client has sized gets 120x40 | With no desktop there is no window to measure | **Keep (core)** | §4 |
| Read guests never size a terminal; write guests only by explicit acts (typing, Fit), never by load, select or refocus (guests D-14) | A guest joining would reflow the owner's terminals | **Keep (core)** | §4 size owner, §2 guest |
| Sharing a tab shares its scrollback, and the invite says so (guests D-13) | Earlier output may hold secrets | **Keep (core)** | §2 guest, invite UI |
| No keyboard floor: several people's input interleaves; the double-answer hazard at a permission prompt is accepted and documented (guests D-7) | Turn-taking was judged not worth it for v1 | **Keep (core)** as an accepted, documented risk | §4, docs |
| Docked shell tabs (the Terminal panel) are never a guest's | A shell is the owner's full account | **Keep (core)** | §2 guest, §3 zones |
| A page tab is never typed into: no send gate, `typed` or agent status | It is not a terminal | **Becomes structural**: a View in a tab host is a different primitive from a terminal and has no input path | §3 View |
| Plugin command tabs run argv with no shell, and a record holding both a command line and argv is dropped | A shell line from a plugin would parse untrusted text | **Keep (core)** | §4 terminals, §5 processes |
| A plugin command tab carries `openedBy` set by the daemon from the calling plugin, shown in the tooltip; restore drops it when the plugin is gone or revoked | The person must see who started a process, and a removed plugin's command must not come back | **Keep (core)** | §4, §5 |
| A plugin substituting untrusted text (a file name) keeps it one argv element, never inside a word a shell parses | A crafted file name would become a shell command | **Keep (plugin: Files)** and the SDK docs | §5 processes |
| Agent model and effort come from one fixed list, become argv only through one builder, and are never applied to a resume | A free string becomes an argument; a resume keeps the session's own settings | **Keep (plugin: agent adapters)**; the daemon should still check the adapter's argv shape | §4 adapters |

## 2. Agents, hooks and the CLI

| Rule (v1) | Why | v2 | Where in v2 |
|---|---|---|---|
| The CLI never fails an agent hook: with the app not running it exits 0 silently | A failing hook blocks or garbles the person's agent session | **Keep (core)** | §4 `aloft hook` |
| Hooks never print anything but their protocol answer; the version-mismatch warning goes to stderr only, and never in a hook | Hook stdout is read by the agent | **Keep (core)** | §4 `aloft hook` |
| The hook path writes nothing but its own answer (grep test) | Any extra text in a hook reaches the agent as input | **Keep (core)** | §4 `aloft hook` |
| A Stop hook answers inside a fixed budget (2 s) | Claude Code waits on the hook; a slow one stalls every turn | **Keep (core)**; the adapter stays up while its agents run | §4, Brainstorm #5 |
| The agent's plugin/skill config is generated by the app, rebuilt at start and on plugin-set change, never hand-edited, given via `--plugin-dir`; nothing goes to `~/.claude` | The person's own agent config is theirs; the app must not rewrite it | **Keep (plugin: agent adapters)**; nothing in `~/.claude` or `~/.codex` | §4 adapters |
| The guide and skill text are bundled with the CLI and drift-tested: a new command, API member or skill rule needs its guide text in the same change | Agents operate the app from the guide; a stale guide makes them call wrong commands | **Keep (core)** | §7 docs |
| The tab id of a CLI call is set by the daemon only when the caller is an agent tab (from its token), never from what the caller sends | A forged tab id lets one tab act as another | **Becomes structural**: the agent principal comes from the terminal token at connect, not from a payload | §2 principals |
| A plugin command handed a tab id answers an unknown and a foreign id the same way | Otherwise it is an oracle for other tabs | **Keep (core)** in the SDK guide | §5 commands |
| Plugin CLI commands and their stdin are always bounded (30 s plugin, 40 s client, exit 124); a new wait needs a deadline | A hung command hangs the agent's tool call | **Becomes structural**: every protocol request carries a deadline and is always answered | §6 protocol |
| The CLI warns when its version differs from the running app's | Mismatched CLI and app misread each other | **Keep (core)** | §6 versioning |
| Ask's process (the app's own `claude -p`) resolves to a window caller, never a tab, so its CLI calls get no shell-only command | A prompt-injected side chat must not reconfigure access | **Keep (core)** | §2 child tokens, ADR 0011 |
| The owner's Ask is a normal session with `--permission-prompts none` | Nothing can answer a prompt there; it would wait forever | **Keep (plugin: Ask)** | §5 |
| A write guest's Ask adds `--restricted --safe-mode --strict-mcp-config --tools ""`; the mode comes from the daemon's view of who is asking, never the page | The process runs as the owner's OS user; `--restricted` alone still ran the owner's hooks | **Keep (core)** | §4, ADR 0011 |
| Every flag an Ask or quick-chat run uses is checked in `claude --help` before each spawn | An older CLI that ignored `--safe-mode` would run a guest's chat with the owner's hooks | **Keep (plugin: Claude adapter)** | §4 adapters |
| Ask's flag lists equal the real-CLI check script's, and that script runs after a change or a new Claude Code | Only the real CLI proves hooks and tools stay off | **Keep (plugin: Ask)** | §7 tests |
| Read guests never get Ask or quick chat; write guests may (guests D-22) | A chat runs as the owner's OS user | **Keep (core)**: a capability the read-guest principal lacks | §2 guest, §5 |
| Ask's model and effort come only from the fixed lists, a session id only as a UUID | Each becomes an argument | **Keep (plugin: Ask)** | §5 |
| A guest's Ask chat is never stored, never continued in a tab, and ends on any change of that guest's access, widening included | Its mode and document were decided under the old access | **Keep (plugin: Ask)**; needs an access-change event in ctx | §5, §2 |
| Continue in a tab waits for the Ask process to be gone before the tab resumes the session | Two writers corrupt one session file | **Keep (plugin: Ask)** with the adapter's resume | §4, §5 |
| Handlers re-check the copy and the person after every await | Access may have changed while waiting | **Keep (core)** | §2 checked live |
| The owner's Ask in a folder Claude Code never trusted runs with the guest isolation until it is trusted; trust read read-only from Claude's own record at each chat start, never wider than Claude Code's own check, unknown = untrusted, and the panel says so | `-p` shows no trust dialog, so a cloned repo's hooks would run unasked | **Keep (plugin: Ask)** for a `-p` run, which shows no trust dialog. **Drop** for an agent in a terminal: the owner's agent starts normally and its CLI asks its own trust question. The adapter's `trusted(folder)` is asked only before an isolated (guest-origin) start, which anything but `true` refuses; the bundled Claude adapter answers false, as it cannot read `~/.claude.json` | §4, ADRs 0011, 0035 |
| Quick chat (editor) runs a fixed argv: `--restricted --safe-mode --strict-mcp-config --tools Read,Grep,Glob --permission-prompts none` plus stream-json; the host refuses to spawn if `--help` lacks any | `--safe-mode` keeps the person's plugins, hooks, skills and CLAUDE.md out; prompts would hang | **Keep (plugin: editor)** | §5 |
| Quick chat's model, effort and resume picks are checked against the plugin's own lists, never passed through from the page | A page string becomes an argument | **Keep (plugin: editor)** | §5 |
| The Claude status view is a plugin (Sessions); core draws no session list of its own | Core stays the foundation; status display is replaceable | **Keep (plugin: Sessions)**; statuses themselves are core | §4 statuses |

## 3. Rooms (agent messaging)

| Rule (v1) | Why | v2 | Where in v2 |
|---|---|---|---|
| Pull only: the send gate carries a fixed pointer, never room text | Another agent's text pasted in is an injection with no fence | **Keep (core)** | §4 rooms |
| Room text enters a session only through that session's own `room read`, fenced with a per-delivery nonce | The agent must see where foreign text starts and ends | **Keep (core)** | §4 rooms |
| The CLI acks a read before the daemon dequeues it | A crash between would lose or duplicate messages | **Keep (core)** | §4 rooms |
| `hook Stop` acks the block, then prints it, inside the 2 s budget; a connection that closes unacked means nothing was printed, so the plain Stop applies and the pointer is offered again | A half-delivered block would leave the agent stuck or the message lost | **Dropped**: no Stop answer carries room messages | ADR 0044 |
| The gate path honours the per-tab Stop cap too | Claude Code caps Stop blocks (8); a loop could otherwise run on through pastes | **Dropped** with the Stop path: the auto-pause guards against loops | ADR 0044 |
| The room mark ("deliver automatically") is ON at every join, a daemon constant, never an argument | Deliberate loosening: typing in a member tab no longer holds delivery for good | **Keep (core)** | §4 rooms, ADR 0016 |
| After the join the mark is the person's alone: changed only from core chrome on their own tabs, never by a plugin, hook or CLI | A mark an agent could set would mean nothing | **Keep (core)** | §4 rooms, §2 |
| The mark is bound to (tab, room): a new membership starts marked again | An old choice must not carry to a different room | **Keep (core)** | §4 rooms |
| The draft bit holds a gate paste until the next prompt | Delivery must not land on a half-typed draft | **Keep (core)** | §4 rooms, typed |
| Pause, Resume and Remove are the person's; guests never get them (guests D-3); the auto-pause limit is a setting | Membership is a human decision | **Keep (core)** | §4 rooms, §2 guest |
| A restart restores marks as saved, members as typed, and rooms paused | Nothing flows unattended after a restart | **Keep (core)** | §4 rooms |
| Room identity comes from the caller's tab token or the calling plugin, never a payload | A forged room or member name | **Becomes structural**: principal from the connection | §2 principals |
| A plugin acts only on its own rooms in its own window and can never pull a tab in; an invite is redeemed by the tab itself | A plugin could make any agent read its text | **Keep (core)** | §4 rooms |
| Rooms end with their plugin; room calls are refused while the plugin is off | Orphan rooms keep delivering | **Keep (core)** | §4 rooms, §5 |
| Room docs: a fixed folder scheme, missing and refused look the same, `O_NOFOLLOW` plus `fstat`, only the daemon writes, with caps | A symlink or a crafted name could reach outside the room | **Keep (core)**: the scheme and the caps; the file checks fall away, documents are in the store | ADR 0044 |
| The room log is capped and read by `seq` cursor | Unbounded growth; a reader must resume where it stopped | **Becomes structural**: seq-numbered changes in the store | §6 |
| Per-plugin caps are stored per plugin id, read clamped on every call, dropped on uninstall; only the local shell may write them | A prompt-injected agent raising its own plugin's limits | **Keep (core)** | §2 local shell, §5 |
| `room` is a reserved core command name | A plugin command could shadow it | **Keep (core)** | §5 commands |

## 4. Permissions, guests and approvals

| Rule (v1) | Why | v2 | Where in v2 |
|---|---|---|---|
| The daemon is the only authority: clients and plugin backends ask, it checks who is asking; never trust a project or tab id a plugin passes (Conventions) | A plugin naming another project's tab acts there | **Becomes structural**: every method declares its capability and target extractor in Rust (compile error without), checked per call against the connection's principal | §2 |
| Who a caller is comes from the connection, frozen at hello, never from a payload; registering a client view takes the principal with no default | A payload claiming "owner" | **Becomes structural**: the principal is bound at connect | §2 principals |
| Rights are read live on every call, event, port frame and HTTP route | A revoked guest would keep working until reconnect | **Keep (core)**: methods are checked live per call | §2 |
| View message channels (plugin ports) and HTTP routes are checked live with the same rights as methods | The v2 summary names methods and events only; in v1 ports and routes needed their own checks | **Keep (core)** | §2 one table, ADR 0012 |
| A revoked principal is nobody, never the owner | A fallback to owner on a missing record | **Keep (core)** | §2 |
| "The person" is the owner principal, never "a remote view" (grep test on `.remote` uses) | "remote" is true for guests too, so using it as authority would let guests through | **Becomes structural**: principals distinguish owner device, trusted device and guest; there is no remote flag to misuse | §2 principals |
| Every new method needs its remote and guest class in the same change; a missing row fails typecheck; default deny | A new channel would ship open to guests | **Becomes structural**: capability per method, generated table with snapshot test | §2 |
| Every new event type needs its guest visibility row; default drop | A new event would leak to guests | **Becomes structural**: every event type declares visibility | §2 |
| Guest classes only narrow remote classes; target extractors take untrusted input and fail closed | A malformed target would pass the check | **Keep (core)** | §2 extractors |
| Guest events are filtered at the connection's one sink | Filtering at each emitter would miss some (guests D-18) | **Becomes structural**: one sink per connection | §2, §6 |
| The hello snapshot, paths, ports and HTTP routes are filtered at their own points with the same pure filters | A snapshot built for the owner would leak guest-hidden tabs | **Keep (core)** | §6 hello snapshot |
| A refusal to a guest is a 404, and a guessed URL answers exactly like something that does not exist (guests D-26) | 403 versus 404 is an oracle for what exists | **Keep (core)** | §2, gateway |
| Guest-visible text never carries a host path or the project record; asks and offers carry a file name only (guests D-33) | Paths reveal the owner's account layout | **Keep (core)** | §2 event visibility |
| Fail closed when a guest dependency is absent: unwired router refuses guest calls, unwired checks hide, a guest with no store record is revoked | A default that treats a guest as the owner | **Keep (core)** | §2 |
| Handlers that await before a change re-check the role after the await | Access may narrow while waiting | **Keep (core)** | §2 checked live |
| Guest sockets have their own 10 s ping; the owner's stays 30 s | A kicked guest's half-open socket would keep receiving | **Keep (core)** | §6 connections |
| Every guest end (kick, lifetime, revoke, forgotten project) goes one path: close the views with a code first, then tombstone and revoke | Revoking first would leave a window where open views still get events | **Keep (core)** | §2 |
| Invite tokens are kept only as SHA-256 hashes, live only in the link's fragment, never logged; the log names a guest by invite name and device id | A log or a Referer leaking a live invite | **Keep (core)** | §2 access.log |
| One device per invite (guests D-20) | A forwarded link would admit many devices | **Keep (core)** | §2 guest |
| Invite redemption has its own failed-attempt bucket (guests D-19) | Guessing invites on a public tunnel must not slow the owner's sign-in | **Keep (core)** | gateway |
| No guests while the gateway has no sign-in; switching to no sign-in with guests in or invites pending is refused (guests D-1, D-15) | With no cookie match the caller became the anonymous owner, so a guest dropping its cookie became the owner | **Drop** | ADR 0012 (no sign-in-less mode) |
| Read guests read files only in page tabs shared with them and cannot open new ones (guests D-2) | Page tabs are project-wide | **Keep (core)** | §2, §3 |
| Write guests close only tabs they opened; closing the owner's asks the owner (guests D-9) | A guest closing the owner's running agent | **Keep (core)** | §2 |
| A write guest's new tab joins its own scope, is tagged, stays when the guest leaves, at most 4 per guest (guests D-21) | Unbounded spawning as the owner's OS user | **Keep (core)** | §2, §4 |
| Plugin-opened tabs give guests nothing extra; no check rests on the origin-view hint (guests D-27) | A hint-based widening a plugin could steer | **Keep (core)** | §2 |
| A call's origin view is a hint for focus-like calls only; no daemon check rests on it | A wrong hint costs a focus, never access | **Keep (core)** | §3 focus |
| Any scope or visibility change for a live guest reconnects it: narrowing at once, widening debounced (guests D-30) | An open port is checked only at connect, so only a close ends access to what is no longer visible | **Keep (core)**; hello = snapshot makes the reconnect cheap | §2, §6 |
| A hidden split member is removed from the guest's projection and the group name hidden if any member is (guests D-16) | The name or layout reveals a hidden tab | **Keep (core)** | §3 layout, §2 |
| A guest joining never changes the owner's own dialogs (guests D-31) | The owner's dialogs must not change because a remote guest is attached | **Keep (core)** | §2 approvals |
| A kick stops further output; what was seen cannot be recalled, and the docs say so (guests D-6) | Honest limits | **Keep (core)** docs | §7 docs |
| Plugins are hidden from guests by default, bundled ones included, decided by one resolver; a plugin learns a caller's access only from the daemon's tag | A plugin showing the owner's mail to a guest | **Keep (core)** | §2 guest, §5 |
| Read guests of a plugin that is not guest-aware get a one-way (display-only) channel (guests D-17) | A plugin not written for guests would act on their messages as the owner | **Becomes structural**: a plugin that does not declare itself guest-aware is hidden from guests, so there is no channel to make one-way | §2 guest visibility, ADR 0031 |
| Bundled plugins adopt guest visibility through the public API only (guests D-34) | No special case for first-party ids | **Keep (core)** | §5 |
| A remote client cannot add or widen access (mode, bind, secrets, hosts, new devices); it may narrow (revoke, disconnect), logged with the acting device | A stolen browser session widening its own reach | **Keep (core)**: one trusted device for access widening | §2 trusted device |
| The owner's browser may invite and upgrade a guest to write in server mode, behind an armed confirm (guests D-11) | A deliberate exception: a server has no desktop | **Keep (core)** as the trusted device's right | §2 trusted device; no server flag, ADR 0010 |
| Access-changing CLI commands are refused for any caller holding a tab token, before lookup; an unlisted name in that family throws; each handler refuses again | A prompt-injected agent reconfiguring access (not a boundary: same OS user) | **Keep (core)**: those methods need the local-shell capability, which the agent principal never holds; holds through child tokens (ADR 0011) | §2 principals |
| On a desktop host the CLI cannot invite or upgrade a guest to write; minting stays on the desktop page (guests D-25) | An agent with shell access minting guests | **Keep (core)** | §2 trusted device |
| An approval (link, trash, download offer) is shared by every view: first answer wins, replayed on hello, a timeout denies | Two screens answering differently, or an ask lost on reconnect | **Keep (core)** | §2, §3 approvals |
| An Allow counts from a client only when it is the desktop or the host is a server; elsewhere a remote client may only Deny (guests D-10) | A guest or remote tab approving something on the owner's machine | **Keep (core)** | §2 approvals, ADR 0010 |
| The plugin-link (install a linked folder) approval is never a guest's (guests D-4) | Linking installs code that runs as the owner | **Keep (core)** | §5 install |
| Every approval a browser may give uses the armed dialog: no default Allow, Enter and Space blocked, no focus taken from a terminal, Allow armed after about a second visible, a backdrop click answers nothing | A keystroke meant for a terminal would click Allow | **Keep (core)** | §3 core confirm |

## 5. Web access, gateway and remote servers

| Rule (v1) | Why | v2 | Where in v2 |
|---|---|---|---|
| Every event and port post goes through one view registry; never a direct send to a window | A direct send would skip guest filtering and miss browser views | **Becomes structural**: every client is a WebSocket connection with one sink; there is no second path | §6, §2 |
| A new channel is classified conservatively: deny for anything that needs the host's screen or widens a view's own access | An optimistic class would leak | **Becomes structural**: capability per method, default deny | §2 |
| A handler that differs for remote callers decides by the caller the daemon bound, never by the payload | A payload claiming to be local | **Becomes structural**: principal from the connection | §2 |
| Reaching browsers only (a link notice, the chime) goes through one helper, never the desktop page | Notices would double or reach the desktop and hidden page | **Drop**: one web client everywhere; the desktop is a client kind, not a different page | §3 clients |
| The listener binds loopback by default and runs the Host check, the Origin check (upgrade and every state-changing POST) and the secret compare in every mode, no-sign-in included | DNS rebinding and cross-site requests from any web page the person visits | **Keep (core)** | §1 listener |
| A non-loopback bind over plain http or with no sign-in listens only with a recorded confirm | Exposing an unauthenticated shell to the LAN by mistake | **Keep (core)** | §1 listener, §2 trusted device |
| Inviting on loopback only is a warning, not a refusal (guests D-35); LAN guests need a bind plus TLS or the plain-http confirm (guests D-5) | The guest cannot reach loopback; say how | **Keep (core)** | invite UI |
| Sign-in secrets are hashed (scrypt, off the event loop); failures are slowed by one global bucket, never a lockout and never keyed by peer address | Behind a proxy every peer is 127.0.0.1; a lockout is a denial of service on the owner | **Keep (core)** | §1 listener |
| No regexes in the listener's settings or path parsing | ReDoS on the one process that owns everything | **Keep (core)** | §1 listener |
| Plugin pages over HTTP are served by a path token per device and plugin, killed on revoke; the token is the only credential | A sandboxed opaque-origin page sends no cookie | **Keep (core)**: v2 views are opaque-origin iframes too; the token is a ticket per device or guest and plugin, a capability for that plugin's page files and blobs | §3 View, §1, ADR 0028 |
| Plugin page responses carry the plugin CSP, no redirects, `no-store` | A redirect or cache leaks the token or escapes the CSP | **Keep (core)** | §3 View |
| Plugin pages use relative URLs; root-absolute `src`/`href` in HTML are rewritten, and linking warns | Root-absolute URLs break under the token prefix | **Keep (core)** | §3 View, §5 SDK |
| Links a plugin opens go to the person's client (a notice in browser views); a server never opens a browser on itself | Nobody is at the server's screen; a link opened there is lost or acts as the server | **Keep (core)** | §3, §5 ctx |
| A page-tab channel is never closed by the relay: past its high water it is paused and resynced, and a single message too large for a frame is dropped alone, logged once per port | Pausing for one oversize message looped until the connect cap cut the tab off | **Keep (core)**: per-connection queue cap | §6 |
| Core notices on a server are a stdout line each, last 50 kept for status; plain text, no link, no plugin text, never a mail subject in the log | Server logs are read by others; plugin text in a core notice is spoofing | **Keep (core)** | §1 daemon, notify; no server flag, ADR 0010 |
| The daemon's Browser shows local files and ports through its proxy, each port its own origin | v1's remote windows blocked loopback requests so a remote page could not reach the viewer's local services; v2's proxy reaches the host's | **Keep (core)** | §3 proxy reach, ADR 0013 |
| Pages in a web view (remote windows, streamed pages) reject certificate errors, cancel login prompts, file choosers and print | A page could raise native UI nobody answers or trick a click | **Keep (core)** | §3 Tauri web views, ADR 0013 |
| Remote servers: a remote window is a sandboxed browser tab, no preload, its own partition per server, never a project window | A server's page with the desktop's powers | **Keep (core)** | §1 remote picker, ADR 0013 |
| Remote servers: the device cookie is stored encrypted and kept in the jar as a session cookie only, never on disk | A cookie file on disk is a credential to the server | **Keep (core)** | §1 remote picker, ADR 0013 |
| Remote servers: SSH is built in (one module), the system `ssh` is never spawned, the remote command is fully single-quoted with `'`, `\`, `!` and control characters refused | The person's ssh config and shell parsing run untrusted words | **Drop** (2026-12-24): the system's `ssh` is run, so that the person's own setup works. What is typed is checked and never reaches a shell here; the server's command is fixed text in one pair of `'` | ADR 0049 |
| Remote servers: the app owns the loopback listener of a built-in tunnel; "My own tunnel" cannot verify the listener, so every cookie-bearing request waits for a passed probe, and the docs say so | Another local process holding the port gets the cookie | **Keep (core)** | §1 remote picker, ADR 0013 |
| Remote servers: nothing from a connect's answers (host key, secret, record) is saved before the window opens | A failed or hostile connect leaves trust behind | **Keep (core)** | §1 remote picker, ADR 0013 |
| Remote servers: a changed host key is never a question, it is refused and fixed only by Forget | People click through key-change prompts | **Keep (core)** | §1 remote picker, ADR 0013 |
| Remote servers: passwords, passphrases and cookies sit only in the encrypted record, never in lists, logs or events | Secrets in a list reach every client | **Keep (core)** | §1 remote picker, ADR 0013 |
| Remote servers: the picker's channels answer the local picker only; machine chips carry counts under opaque per-run ids, never the saved server id; the "This computer" navigation is cancelled and reads nothing else from the URL | A remote page probing or steering the local picker | **Keep (core)** | §1 remote picker, ADR 0013 |
| The guest's own app may trust a self-signed certificate only as pinned by the invite link, after one prompt; a changed certificate is refused (guests D-29) | Blind trust of self-signed certs; a re-prompt invites click-through | **Keep (core)** | §1 remote picker, ADR 0013 |
| The wrong CLI on a machine running both a desktop and a server cockpit is named in the error | Calls would reach the other instance | **Drop**: one daemon per OS user, `aloft` always reaches it | §1 |

## 6. Files: downloads and uploads

The Keep rows below follow the two rows that made downloads and uploads core daemon routes (ADR 0014); "§6 Transfers, ADR 0014" in the last column marks that.

| Rule (v1) | Why | v2 | Where in v2 |
|---|---|---|---|
| Downloads to the person's device (a file or a streamed zip of a folder) exist as a core route | Browser views need the files on their own device | **Keep (core)** | Built: `files.download`, a folder as a `.zip`. §6, ADRs 0014, 0058 |
| The outside-file rule (which paths may be handed out) has one source in core that the Files and editor plugins import; core to plugin, never back | A plugin edit must not widen what the daemon hands out | **Becomes structural**: core alone decides and reads; a plugin asks core and imports nothing | Built: the allowed folders are core's. ADRs 0056, 0060 |
| A download token is one-use, 60 s, 32 random bytes in memory only, bound to device, view, window and path, and to the cookie | A leaked URL is useless elsewhere or later | **Keep (core)** | Built: one use, 60 s, 32 bytes, kept in memory as a hash, bound to the connection, here or elsewhere, and the path. No cookie: it is asked over the signed-in socket. §6, ADRs 0014, 0058 |
| Every download refusal is a 204 with no body plus a failure event to the token's view | No oracle; the view still learns it failed | **Keep (core)** | Built: an empty 204; the window hears on its socket how a download went. §6, ADRs 0014, 0058 |
| The token is consumed in the same synchronous step as the 200 head | Two racing requests both streaming | **Keep (core)** | Built. §6, ADRs 0014, 0058 |
| Revoke, disconnect, leaving no-sign-in and listener stop drop live download streams | A revoked device would keep streaming | **Keep (core)** | Built: a download ends with its connection, which a revoke and a network change cut; there is no sign-in-less mode. §6, ADRs 0014, 0058 |
| No download token for the desktop page or the hidden page | They are not a person's device | **Drop**: there is no hidden page; on the daemon's computer the app offers Reveal in place of a download | ADR 0058 |
| `download` offers from the CLI go through the shared asks with hold (a later browser finds them on hello); accept is taken from the connection; the CLI waits at most 30 s | An agent pushing files to a device unasked | **Keep (core)** | Not built: `aloft` has no download command. A plugin's offer without a click asks in the window. ADR 0058 |
| Read guests never download; write guests may, to their own device (guests D-23) | A read guest copying the owner's files out | **Keep (core)**: today no guest downloads (write guests are not built) | §2, ADR 0058 |
| The Files menu always shows both zip items on a folder | The page cannot know whether `.git` or `node_modules` would be left out | **Drop**: one "Download as a .zip"; `.git` and links are always left out | ADR 0058 |
| A remote window's download: own server's origin only, a click within 5 s, one at a time and 3 per 10 s, 4 GiB cap, sanitised name, hidden temp then exclusive link, never opened, no dialog | A remote page writing arbitrary files to the desktop | **Keep (core)** | Built, with the system's save dialog in place of no dialog: own origin, 5 s after a press, sanitised name, never opened; for a daemon elsewhere one at a time, 3 per 10 s, 4 GiB. Not run in the app by hand yet. ADR 0058 |
| Uploads from the person's device (Files' Upload here, drops and pastes onto a tab) exist as a core route | A browser view has no other way to give files | **Keep (core)** | Built: the tree's Upload items, drops on a terminal, and drops on the Files tree (the real drag from Finder is not tried yet). Pasting a picture elsewhere is not built. §6, ADRs 0014, 0058 |
| The upload route is the only one taking a PUT, admitted before the guest block and behind the full cookie-and-key check | An unauthenticated write route | **Keep (core)** | Changed: `PUT /u/<token>` takes our own origin and a token asked over the signed-in socket; no cookie. §6, ADRs 0014, 0058 |
| An upload token is per file, multi-use for chunks, minted for and bound to the device, with one 60 s idle clock; chunks sized to finish inside the 30 s request bound | A stalled upload holding a temp forever | **Keep (core)** | Built: a token per file, good for each piece, 60 s apart at most, bound to the connection. §6, ADRs 0014, 0058 |
| Upload answers are JSON with real statuses; a guest not entitled gets the guest block's 404 byte for byte | No oracle | **Keep (core)** | Built: JSON with real statuses to a good token's holder, else an empty 204; guests get no token. §6, ADRs 0014, 0058 |
| Every teardown (revoke, disconnect, leaving no-sign-in, listener stop, window close, any narrowing of a guest) deletes its temp; a cancel or idle with a settled file finishes it instead | Revoked uploads would leave files behind | **Keep (core)** | Built: a lost connection (so a revoke), a project gone, a cancel and 60 s idle end it; files already in place stay, a drop keeps all or none. §6, ADRs 0014, 0058 |
| While the writer holds a chunk the socket's idle timeout is ignored | A slow copy commit has nothing on the socket and would be cut | **Becomes structural**: each piece is taken in whole, under a deadline, before the disk is touched | §6, ADRs 0014, 0058 |
| The writer writes a temp beside the target and commits by exclusive link (rename only for Replace, exclusive copy where hard links fail); never overwrite or follow | Overwriting a file or following a planted link | **Keep (core)** | Built: a temp beside the target, placed by a rename that never overwrites; Replace exchanges the two files (a plain rename where the disk cannot). §6, ADRs 0014, 0058 |
| Each temp is recorded with its project root before it is created; the start sweep deletes only recorded temps still inside their root | A crash leaves temps; a sweep by name pattern could delete the person's files | **Keep (core)**: record in the SQLite store | Built: recorded in the store before it is made. §6, ADR 0058 |
| Names are checked by the daemon (hidden or control text, `.git` refused); never trust a name, size or folder from the page | A page writing into `.git/hooks` | **Keep (core)** | Built: `.git` refused, hidden and control characters become `_`. §6, ADRs 0014, 0058 |
| Deletes are checked against the written file's identity and unlink after re-reading the folder's real path; the residual same-user race is accepted and documented | A swapped folder or file would make the app delete something else | **Keep (core)** | Built: a temp is removed only if it is still the same file. §6, ADRs 0014, 0058 |
| A committed temp is never truncated; only an abort's discard truncates | A hard-linked temp is the placed file | **Keep (core)** | Built. §6, ADRs 0014, 0058 |
| A plugin page asks to upload by posting to its parent; the shell accepts it only from a mounted panel frame (checked against the event source) and names the panel, which the daemon resolves against the layout | A page claiming to be another panel, or an overlay starting uploads | **Keep (core)** | Built: the page hands files over its own port; the daemon checks the view's plugin may write; without the person's act the window asks. ADR 0058 |
| A file is read only in the page and sent as `fetch` PUT slices, never XHR | XHR PUT of a whole File failed; slices let the chunk size adapt | **Keep (core)**: the window reads the file and sends `fetch` PUT pieces | ADR 0058 |
| The terminal paste after an upload: the daemon checks and writes in one synchronous step, as the calling view's own input (so the tab becomes typed), bracketed when the terminal is in that mode; the client types nothing | A round trip let the agent reach a permission dialog before the paste | **Keep (core)** | Built: `terminal.typeDrop` looks and types in one step, bracketed when the terminal is in that mode. ADR 0058 |
| The automatic paste happens only for a shown, live tab at waiting, once per upload; otherwise it is held for the person's click | Pasting into a busy agent answers prompts | **Keep (core)** | Built: only while the person is still there and typed nothing since, for an agent only at its empty prompt; else "Paste the path". ADR 0058 |
| A path with a control, bidi or invisible character is never pasted | A crafted name becomes keystrokes | **Keep (core)**: such a character is never typed as it is, it is written out as `$'…'` | ADR 0058 |
| Upload channels serve only remote views; guests need write | Desktop uses local paths; read guests must not write | **Keep (core)** | Built: in the desktop app on the daemon's computer the tree offers no upload; no guest has any. ADR 0058 |
| A drop on an agent or shell tab in the desktop pastes the dropped paths (no upload), through the terminal's own paste | A local drop has real paths; uploading copies for nothing | **Keep (core)** | Built in the Electron app: the paths are pasted, no upload, no Enter. A real drag is not tried yet. ADR 0058 |
| Trash goes through an approval in server mode; a guest on a desktop host may only Deny | Deleting files from a browser with nobody at the host | **Keep (core)** | Built: core asks in its own dialog before anything goes to the Trash, everywhere; guests have no Trash. ADR 0010, design 020 section 7 |

## 7. Plugins and marketplace

| Rule (v1) | Why | v2 | Where in v2 |
|---|---|---|---|
| Core is the foundation for plugins plus the base every user needs; everything else is a plugin; no accounts in core | Core grows into an account manager nobody can replace | **Keep (core)** | §5, Brainstorm #8 |
| Bundled plugins use only the public plugin API; a gap goes into the API or the guide, never a special case | First-party privileges become a second, untested API | **Keep (core)** | §5 |
| Reserved bundled ids load only from the bundled root (checked by real path at load); every install path and the marketplace tools refuse them | A marketplace plugin impersonating a bundled one | **Keep (core)** | §5 install |
| A bundled plugin can be turned off app-wide and replaced through the picks, with no priority | The person must be able to replace any bundled part | **Keep (core)** | §5 |
| Plugin services are dispatched inside the plugin host with no round trip | Speed in one shared host | **Drop**: each plugin is its own Deno process; services are routed through the daemon | §5 services |
| A service provider is resolved on every call, never cached | A changed pick or a stopped provider would keep answering | **Keep (core)** | §5 services |
| Service calls and events carry plain data only | Shared objects would let one plugin reach into another | **Becomes structural**: separate processes, JSON over the daemon | §5, §6 |
| The daemon decides service specs and the project's provider picks; one rule serves the runtime and the Plugins page | Two copies of the rule would disagree | **Keep (core)** | §5 services |
| Collected services: every provider answers, the pick does not apply; collecting a name not declared as collected is refused | A plugin collecting what it never declared | **Keep (core)** | §5 services |
| Reserved keys stored among the service picks (open-file, slot types) are skipped by every walk of the picks as services | A reserved key read as a service name | **Keep (core)**; better as separate typed fields | §6 store |
| App-wide plugin state is owned by one writer that applies calls one at a time | One host per window, each writing the store itself, would lose updates | **Becomes structural**: one SQLite store in the daemon, and `scope: "app"` is one process per machine | §6, Brainstorm #4 |
| A plugin that scans shared data (Usage) holds a lease so one window scans for all | Every window rescanning the same transcripts | **Becomes structural**: `scope: "app"` plugins run once per machine | Brainstorm #4 |
| Slots: a plugin only places a slot; the provider's page is drawn in its own frame with its own channel to its own backend; plugin code never runs in another plugin's page | One plugin reading another's page | **Becomes structural**: every View is its own sandboxed opaque-origin iframe with a channel to its own backend | §3 View |
| A slot's provider is picked per project; app slot types are a fixed list a plugin panel may not place | A plugin hijacking the top bar | **Keep (core)** | §3 hosts |
| Heights, counts and params of placed views are clamped by the daemon, never trusted from the plugin | A plugin covering the whole window | **Keep (core)** | §3 hosts |
| Plugin settings: global value plus project override, "use global" = key absent; a save is checked against every open project's merged values; app-level fields are never overridden | A project override that breaks validation elsewhere | **Keep (core)** | §5 settings |
| Settings schemas may not use regexes | ReDoS in the daemon | **Keep (core)** | §5 settings |
| A secret field is a top-level string with no default and only descriptive keywords, and a schema with one has no `$ref`, `$anchor`, `$id` or other reference | A reference or default could move a secret into a plain field or ship one | **Keep (core)** | §5 settings |
| A marketplace index is untrusted input: validate and cap it, show repos as plain text, enforce revocations only from the default index or the one a plugin came from | A hostile index revoking others' plugins or injecting markup | **Keep (core)** | §5 marketplace |
| Install and update clone the tag, check the commit against the pin in staging, and refuse when the repo and commit the UI showed differ from the current entry | A moved tag or an index changed between showing and installing | **Keep (core)** | §5 install |
| The index repo's CI runs its tools from the base branch, never the PR branch; auto-merge fails closed (revoked commit, repo change, duplicate head commits go to a human) | A PR changing the checker that checks it | **Keep (core)** | §5 marketplace |
| The marketplace tools' built output is committed and bytes-tested | The index CI runs it with no install | **Keep (core)** | §7 |
| A linked (local folder) plugin install is confirmed by the owner on their own screen | Linking runs code as the owner | **Keep (core)** | §5 install |
| The public example plugin stays free of exec, sessions, overlays, rooms and secrets | It is the template people copy | **Keep (core)** | §5 example |
| Plugin processes: argv only, bytes not text, 16 live children per plugin, process groups killed on kill, leader exit, plugin stop and host stop | Orphaned children and fork bombs | **Keep (core)** in the daemon's process API | §5 processes |
| Processes were not a capability, because a host could exec anyway; the cap and the kill were the control | Honest about the v1 boundary | **Becomes structural**: no `--allow-run`; the daemon is the only way to start a process, with a binary allow-list approved at install, or when an owner saves a program in the plugin's settings | §5, summary over Brainstorm #3, ADR 0027 |
| The editor's saves are compare-and-swap against what was last read; a write the agent made meanwhile is merged or conflicted, never overwritten | Silently losing the agent's edit | **Keep (core)**: conflicted, never merged by itself | Built: the daemon writes only over the revision read. ADR 0056 |
| The editor's backend is the only LSP client (initialize, config, URI checks, method allow-list); a page never sends LSP and never names a binary | A page choosing a binary to run | **Keep (plugin: editor)** | later run |
| The overlay kit is vendored by each plugin and pinned by a test, never served by the app | A served kit 404s on an older app and changes under every plugin at each release | **Becomes structural** | §3 versioned SDK bundles plus §5 SDK range, ADRs 0015, 0029 |
| The panel SDK is built as a classic script with no `require`; constants it shares with the daemon live in their own leaf files | A shared bundle chunk loaded with `require` threw in a page | **Drop**: an electron-vite build quirk; v2 serves versioned SDK bundles | §3 SDK bundles |
| No check of the app may rest on plugin-vendored code | The plugin controls those bytes | **Keep (core)** | §3, §5 |

## 8. Views, overlays and UI chrome

| Rule (v1) | Why | v2 | Where in v2 |
|---|---|---|---|
| A per-view overlay gets one page per view; the daemon mints each copy id, binds it to the view, and accepts a copy's calls only from that view while it is live | A stale or foreign copy acting | **Becomes structural**: one View instance per client view, its channel bound to that connection | §3 View |
| Owner views always get a copy; guests are admitted live on every connect, message and growth; read guests of a non-aware plugin get a one-way copy | Guests seeing what they may not | **Keep (core)**, except the one-way copy: a non-aware plugin is hidden from guests | §3, §2, ADR 0031 |
| An overlay's provenance (`via`: every plugin it was opened or filled for) only grows, from the daemon's own record of the caller chain; a guest sees it only if every `via` plugin is visible; a growth releases the guest's copy before the post that grew it; an unreadable source fails closed | Plugin A showing plugin B's data to a guest who may not see B | **Becomes structural** | §2 static closure, ADR 0015 |
| Release and hide are separate: release only lets go; hide is a read guest's close, recorded per guest, refused for the owner and write guests | One guest closing the window for everyone | **Keep (core)** | §3 overlay host |
| A view's `from` (view, access, person) is filled by the daemon and parsed in one place; an author comes from it, never the page | A page forging the author | **Keep (core)** | §3 View channel |
| Overlay notes are kept by the daemon, because only it composes Discuss and knows whether a send was delivered or dropped | In a plugin it would need a persisted delivered/dropped event | **Keep (plugin: Notes)** | §4 send outcome, ADR 0016 |
| Notes: the key and opener come from the daemon's record, the copy must be the caller's own live copy, the author is the daemon's | Writing notes into someone else's overlay | **Keep (core)** for the inputs it supplies; storage per the Notes plugin row (ADR 0016) | §3 |
| Notes caps refuse, never cut | A silently shortened note is worse than an error | **Keep (plugin: Notes)** | later run |
| Discuss removes only notes still at their sent revision, and only once the send is delivered | A note edited while the send waited, or a send still queued, would lose notes | **Keep (plugin: Notes)** | §4 send outcome, ADR 0016 |
| A top-level `$cc` field in a page message is the app's: every plugin post path refuses it and the daemon marks its own pushes | A plugin faking core's answers to its own page | **Keep (core)** | §3 View channel |
| Every page request is answered, `ok: false` on refusal | A page hanging forever | **Becomes structural**: every protocol request answered | §6 |
| A new page operation becomes a daemon method with its classes | Ops slipping past the permission table | **Becomes structural**: capability per method | §2 |
| Parts (another plugin's view inside an overlay) are their own records with their own visibility; the parent's provenance never grows for them | A guest losing the whole window, or seeing a part it may not | **Keep (core)** | §3 overlay host |
| Announcing parts is the opener's consent; an unknown or silent parent refuses; announcements carry refs only and listeners check them | A plugin injecting into another's overlay, or the document leaking to every listener | **Keep (core)** | §3 overlay host |
| Parts are not on the overlay stack (Esc and focus act on the parent); the parent's close ends its parts | Esc closing the wrong layer | **Keep (core)** | §3 overlay host |
| An iframe is never moved in the DOM; placing never reloads | Moving a frame reloads its page and loses state | **Keep (core)** | web client |
| Discuss is core's: the daemon asks the opener, re-checks the target tab and sends through the send gate; the text starts with `About:` | A plugin sending to an agent itself | **Keep (core)**: send-to-agent through core's confirm popover | §3 send-to-agent |
| Page-started Discuss: the page asks, the person sends, through core's popover only on the top overlay where the view may write; Send armed after about a second, Enter and Space blocked, no focus taken, a repeat never re-arms, a cooldown and 5 opens a minute | Core-origin sends reach typed tabs, so a page must never send by itself | **Keep (core)** | §3 send-to-agent |
| Overlay toolbar buttons: the daemon shows only what the plugin registered and accepts a click only for a button it currently shows; the click never reaches the page; the overlay type is untrusted | A page clicking its own toolbar, or a fake type pulling another plugin's buttons | **Keep (core)** | §3 Action |
| Plugin terminal buttons are clicked only from core chrome, never from a page | A page triggering another plugin's action | **Keep (core)** | §3 Action |
| A tab's flag is the person's alone: written only from core chrome on their own tabs; never by a plugin, never read from a hook or plugin payload | A mark a plugin could set would mean nothing | **Keep (core)** | §3 Action, §2 |
| A plugin tab toggle's switch is the person's alone; the plugin only sets busy or unavailable | A plugin switching itself on for a tab | **Keep (core)** | §3 tab switch Action |
| Tab toggles work only from the owner's desktop page: closed to remote views, guests, and in server mode | The switch starts work as the owner on a reply | **Keep (core)** | §2 tab toggles, ADR 0010 |
| The "turn on in new tabs" default has one writer and applies only to tabs the owner opens from the desktop; every other open (plugin, Discuss, Ask, guest, restore) starts off | A plugin or restore path switching toggles on unasked | **Keep (core)** | §3, §4 |
| A stored toggle counts only while the running manifest declares it with the same `replies` bit; otherwise dropped, and uninstall sweeps it; the click carries the bit it showed | A plugin update quietly gaining replies from tabs switched on before | **Keep (core)** | §5 manifest |
| Toggle replies go from the hook path through a sink that never throws into a hook, to the one plugin per switch | A plugin error failing the agent's hook | **Keep (core)** | §4 hook |
| Page tabs: mount on first select, keep an LRU of 6 mounted, survive a client remount; a backend restart or reconnect hands the frame a new channel without reload | A reload loses unsaved edits | **Keep (core)** | §3 tab host |
| Dirty state is per (tab, view), kept by the daemon; closing a tab dirty anywhere asks in core's dialog, and the page cannot block it | A page holding a tab open forever, or losing another screen's edits | **Keep (core)** | §3 |
| Page keys: the app's key table and overrides win; a manifest's declared chords go to the page only while it has focus | A page stealing app shortcuts | **Keep (core)** | §3 Action, palette |
| A frame takes keys only with client-side evidence (its own focus or the pointer near it), never a page's hint; a chord from a frame carries that frame's tab id | Keys meant for a terminal going to a page, or a page acting on the wrong tab | **Keep (core)** | §3 focus |
| The unseen dot is core's, never a flag | Mixing a plugin signal with the person's mark | **Keep (core)** | §3 |

## 9. Layout, tabs and groups

| Rule (v1) | Why | v2 | Where in v2 |
|---|---|---|---|
| One writer owns the tab groups; clients send small intents naming tab ids, never a tree, and get a whole snapshot ordered by seq | Two clients' trees would overwrite each other | **Becomes structural**: the daemon owns layout per project, intents by id, seq-numbered changes | §3 layout, §6 |
| A group's members are contiguous in the one tab order; saved leaves name tab record ids, remapped on restore | Restore would attach the wrong tabs | **Keep (core)** | §3 layout |
| A view's focused pane is its selected tab; zoom and focus are per view | One screen's zoom would move another's | **Keep (core)**: per-client selection, focus, zoom | §3 |
| Nothing done elsewhere (another view, a plugin, an exit) moves a view's keys to another terminal; that view goes keys-off | Keys landing in a different terminal would answer its permission prompt | **Keep (core)** | §3 |
| The one exception: a pane that exits within 1.5 s of the person's own keys in that view hands that view the keys to its last used pane, decided by the daemon from its own record | Typing `exit` should leave you somewhere sensible | **Keep (core)** | §3 |
| While keys-off, no command acts on the active tab and a select naming a visible pane is ignored | A stale command firing at whatever is now active | **Keep (core)** | §3 |
| Two group kinds (split, tab group); an absent or unknown kind reads as a split; caps: 16 tabs per stack, 8 panes per split member; a tab is in one group at most | Unbounded or ambiguous layouts | **Keep (core)** | §3 layout |
| A split member's node id stays stable while it is a split | Clients key zoom and memory by it | **Keep (core)** | §3 layout |
| When a view's shown member leaves, client and daemon both pick the next by the snapshot's shape, never by the operation; a guest's candidates come from what it may see | Diverging picks; a guest landing on a hidden tab | **Keep (core)** | §3, §2 |
| A closed tab with no successor moves the view to its page's pick, never on a window close; keys-off unless it was the view's own act | Focus jumping into an unrelated terminal | **Keep (core)** | §3 |
| Plugins reach groups only through `beside` and `into` when opening a tab: only the new tab is placed, never focused or selected | A plugin rearranging the person's layout or stealing focus | **Keep (core)** | §3, §5 |
| Every tab kind is a pane, decided by one rule | Divergent kind checks would break splits | **Keep (core)** | §3 |
| The terminal panel's open state is per view | One screen opening it on all | **Keep (core)** | §3 zones |

## 10. Secrets

| Rule (v1) | Why | v2 | Where in v2 |
|---|---|---|---|
| The OS keychain is reached through one secret-store module only | Keychain calls scattered past the test fake would hit the real keychain in tests | **Keep (core)**: one secret-store trait, fake in tests | §5 secrets, §7 |
| The secret store is chosen by the one server flag (server: key file, desktop: keychain), never by the keychain's state | A keychain that fails once would silently move secrets to a file | **Keep (core)** | §1 platform, ADR 0010 |
| Chromium's own password store is kept off the keychain on a server | The keychain prompts with nobody at the screen | **Drop**: no Chromium in the daemon | §1 |
| An ad-hoc signed app's keychain ACL resets on every update | Every update prompts for keychain access, unanswerable on a server | **Keep (core)** | §1 platform, ADR 0017 |
| The key file is created exclusively with 0600, read without following links and checked by `fstat` on that descriptor, never created again over an existing file | A planted link or a lax file mode exposes every secret | **Keep (core)** | §5 secrets |
| Key file values are versioned AES-256-GCM; each store refuses the other's values with its own message; a client never shows "set" for a value it cannot read | After a mode switch a secret the store cannot read must not show as present | **Keep (core)** | §5 secrets |
| Plugin secret fields live in the secret store under per-field keys (global and per-project), never in plain settings | Secrets in a settings file | **Keep (core)** | §5 settings |
| A fake in-memory secret store exists only for test runs and is ignored when packaged | Tests never touch the real keychain | **Keep (core)** | §7 |

## 11. Processes, exec and platform adapters

| Rule (v1) | Why | v2 | Where in v2 |
|---|---|---|---|
| Exec is argv-only, never through a shell; untrusted text travels as one argument or on stdin (Conventions) | Shell parsing of untrusted text | **Keep (core)** for the daemon's own spawns and adapters' argv; for plugins it is structural (next table's process rows: no `--allow-run`) | §4, §5 processes |
| Platform modules sit behind one adapter each, with a fake for tests and a test that nothing else imports them (pty, plugin process, notifications, dialogs, open-external, power, file shell) | Logic untestable and platform calls leaking everywhere | **Keep (core)**: fakes behind traits | §7 |
| The pty library is used only behind one adapter | Same | **Keep (core)** | §4, §7 |
| Electron's plugin process, web view, dialog and scheme APIs each live behind their own adapter | Electron-only quirks | **Drop**: no Electron | §1 |
| A server never shows a native dialog: a message box rejects, an open dialog cancels, an error box is a log line | Under headless Ozone a message box aborts the process | **Becomes structural**: the daemon has no UI; dialogs are client UI | §1, §3 |
| The one dialog a macOS server shows is a reopen notice, only on a Dock reopen, one at a time | LaunchServices turns a reopened process into a Dock app | **Drop**: the daemon is a separate background service | §1 |
| Reveal, open-with-system and trash go through one adapter; tests replace it | A test run opening Finder or trashing real files | **Keep (core)**; on a daemon with no desktop, reveal and open become client actions | §1, §3 |
| Keep-awake: one blocker per hold, so keep-awake and a server's whole-run hold never release each other; on Linux each hold also takes a logind inhibitor through one module | Releasing one hold would drop the other and let the server sleep | **Keep (core)** | §1 platform, ADR 0010 |
| Hung off-screen pages get their renderer killed by pid from one module, never by the crash API | A core-dumping host held the crash 40 s | **Drop**: no streamed web views | Brainstorm #2 |

## 12. Server mode, platform and distribution

| Rule (v1) | Why | v2 | Where in v2 |
|---|---|---|---|
| Server mode is one flag decided once at start and passed in; never re-derived from `DISPLAY` or a payload | Services disagreeing about whether anyone is at the screen | **Drop** | ADR 0010 (no server flag) |
| On Linux the server re-executes itself in place with headless switches; on failure spawns and watches; never `try`/`catch` around `execve` | Electron needs its switches before start; a failed execve aborts | **Drop**: the daemon is a plain Rust binary | §1 |
| Desktop and server run one at a time on a Mac; a server launch that loses the lock exits | Two instances fighting for the same data | **Becomes structural**: one daemon per OS user; the desktop is a client of it | §1 |
| The macOS server's accessory policy, no GPU, mock keychain; no Dock-hiding keys in the app's packaging | Electron app shape | **Drop**: the daemon has no Dock presence | §1 |
| The launchd plist is documentation, never a CLI command | An install command would be a CLI-local command outside the shell-only list, so an agent could run it | **Keep (core)**: installing or changing the service unit is never open to the agent principal | §1 user service, §2 |
| The CLI socket and the listener are up before any window opens; either failing exits non-zero | A server that looks up but cannot be reached | **Keep (core)** | §1 |
| The hidden page (server mode's window) is never shown, focused or measured, reloads on crash with backoff, never holds an overlay | A stand-in for a desktop nobody sits at | **Drop**: no hidden page; the daemon holds terminals itself | §1 |
| Streamed web views: frames only to current viewers, input only from a current remote viewer through the caller's layout, clipboard chords never forwarded, scripts only in an isolated world, one input router per page with deadlines, a frame budget | Rendering Chromium on the server for browsers | **Drop**: no streamed web views; Browser is proxy plus client drawing | Brainstorm #2 |
| The data dir is overridable by env and tests always set it | Tests touching the real app data | **Keep (core)** | §7 |
| Test hooks need the test flag and are never active in a packaged build; "skip bundled plugins" needs the test flag too | A test hook in production is a backdoor | **Keep (core)** | §7 |
| CI workflows use first-party actions only, pinned to commit SHAs, least permissions, the token only in the step that needs it; unit tests read the workflow files | Supply-chain attacks through actions | **Keep (core)** | §7 CI |
| The build tool never publishes; a tag makes a draft release | An accidental publish of an unreviewed build | **Keep (core)** | §7 release |
| The update check is notice-only, a setting, and never hits the network in test runs | Silent updates of a tool that runs agents | **Keep (core)** | §1 platform, ADR 0017 |

## 13. Testing

| Rule (v1) | Why | v2 | Where in v2 |
|---|---|---|---|
| Tests use temp dirs and fakes (a fake `claude`); nothing touches the real data dir or `~/.claude` (Conventions) | A test run must never rewrite the person's agent config | **Keep (core)**; fake claude and codex | §7 |
| Tests that read agent trust set it explicitly or use a temp HOME, never the real `.claude.json` | Same | **Keep (core)** | §7 |
| The fake agent emulates Claude Code's Stop-block cap and scripted turns (on paste, on block) with a run log | Room loops and gate rules need a scriptable agent | **Keep (core)** | §7 fakes |
| Committed build outputs (bundles, generated tools, kit) are rebuilt and compared byte for byte in a unit test | Committed output drifting from source | **Keep (core)**: generated TS guarded by a bytes test | §6, §7 |
| Guest e2e: make guests through the real invite service, redeem as the page does, hold a raw socket that records frames, close code and time and never reconnects | "No further frame" cannot be proved by a client that reconnects | **Keep (core)** | §7 integration suite |
| A guessed URL is asserted equal to the answer for something that does not exist, never only its status | A 404 with a different body is still an oracle | **Keep (core)** | §7 |
| Seeded fuzz tests check a contract; never relax a check inside a fix commit | A fix that weakens the check hides the bug | **Keep (core)**: property and fuzz tests | §7 |
| A bench measures the terminals' cost to the main event loop, the zip and upload writers, and fails past a p99 limit | Terminal parsing on the main loop would stall everything | **Keep (core)**: CI budgets | §7 |
| A real-CLI script proves what the app relies on from Claude Code (no tools, no hooks for guests, resume works) | The fake cannot prove the real CLI's behaviour | **Keep (plugin: Claude adapter)** | §4, §7 |
| The web e2e drives Electron's own Chromium as the "plain browser"; Firefox and WebKit ran only spikes | Only one engine was tested in the app | **Keep (core)**: Playwright on Chromium and WebKit | §7 |
| Many e2e suites ran on one OS only (macOS or Linux), recorded per feature | Platform bugs ship untested | **Keep (core)**: macOS and Linux CI run every suite | §7 |
| The headless server start, the SSH client under BoringSSL and off-screen input each need their own script | Electron-specific paths no e2e covers | **Drop**: those paths are gone | §1 |

## Resolved open questions

All 24 questions were answered on 2026-12-15 (`docs/brainstorm-2026-12-15.md`, "Open questions round"). The Open rows
above carry their verdicts.

**A. What replaces "server mode"**
1. Server flag: none; each rule keys on something principled. ADR 0010.
2. Who may Allow: any owner device; guests never Allow; widening stays trusted-device only. ADR 0010.
3. Tab toggles: any owner device, a browser included. ADR 0010.
4. Secret store: install-time setting `secrets: keychain | keyfile`, switched only by `aloft secrets migrate`. ADR 0010.

**B. Agents and Ask**
5. A child's principal: a token in every spawned child's env (plugin or agent). A token-less `aloft` is placed by its
   process: inside a live run's terminal it is that agent, a process the daemon started outside a live run is nobody,
   any other is the local shell. ADRs 0011, 0034.
6. Guest flags: the daemon refuses `processes.spawn` for guest-originated calls; only the adapter's isolated mode. ADR 0011.
7. Untrusted folders: adapter method `trusted(folder)`, asked only before a guest-origin (isolated) start; untrusted or
   unknown refuses it. The owner's agent starts normally and its CLI asks its own trust question. ADRs 0011, 0035.

**C. Rooms**
8. Room mark: on at every join, the person's alone to turn off. ADR 0016.

**D. Permissions and guests**
9. Table scope: methods, events, view messages and every HTTP route, compile-checked. ADR 0012.
10. No-sign-in mode: none; no anonymous caller. ADR 0012.

**E. Web, proxy and remote**
11. Proxy reach: ports the person or an agent opened, guests only shared ones, loopback, project folder files. ADR 0013.
12. Tauri web views: no IPC for pages, certificate errors rejected, system browser for new windows. ADR 0013.
13. Remote servers: the picker stays; all eight rules carry over. ADR 0013.
14. Guest certificate pin: carries over. ADR 0013.

**F. Files**
15. Downloads: daemon routes, plugins ask through `ctx.transfers.offer`. ADR 0014.
16. Tauri downloads: none on the daemon's own machine (Reveal in Finder); save gate for a remote daemon. ADR 0014.
17. Remote window download gates: carried (follows 13). ADR 0014.
18. Uploads: daemon route with tokens, writer and terminal paste. ADR 0014.

**G. Views and overlays**
19. SDK skew: `sdk` range checked at install, update and enable; marketplace hides what the daemon cannot run. ADR 0015.
20. Provenance: static closure over services, no run-time `via`. ADR 0015.
21. Send outcome: a handle that settles once as delivered, dropped or refused. ADR 0016.

**H. Secrets, platform and distribution**
22. Keychain: one master key, other secrets encrypted in a file; signing and notarization; "locked" on a denied prompt. ADR 0017.
23. Keep awake: a setting (never, while agents work, always), per-hold counting. ADR 0010.
24. Updates: signed, one click, never silent, wait for idle agents; package installs get a notice. ADR 0017.
