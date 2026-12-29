# Design: rooms

Approved by Oleg on 2026-12-22, with the mock-up (`docs/ux/screens/room.html`) and the Codex rule in §7. Follows
`brief.md`.

## What was probed

On Linux, 2026-12-22, codex-cli 0.179.0, with a throwaway `CODEX_HOME` and no model:
- `codex sandbox` in `read-only` and in `workspace-write`: a connect to a unix socket is refused ("Operation not
  permitted"). With `network_access=true` it works.
- `codex execpolicy check` with `prefix_rule(pattern=["aloft","room"], decision="allow")`: allows `aloft room read` and
  `aloft room send bob hi`; does not match `aloft open`, `aloft agent send 3 x` or `aloft --stdin room read`.
- Codex's docs (learn.chatgpt.com/docs/agent-configuration/rules): `allow` is "Run the command outside the sandbox
  without prompting"; plain chains (`&&`, `|`) are checked part by part; a script with a redirection or a substitution
  counts as one command, so the rule does not match it.

Not probed: that a real Codex session reads the rule from the home agentloft builds and runs the command unasked, and
anything on macOS. `scripts/check-agent-clis` gets that check first (Order of work).

## 1. Core, with plugins on top

Core keeps rooms, members, messages and documents, delivers, and shows a room. A plugin makes a room and decides what
it is for. So every room has the same view, the same Pause and the same rules, whichever plugin made it.

## 2. How a message reaches an agent

The brief expected a new adapter method, because cc-cockpit answers Claude's Stop hook with "messages are waiting".
**It is not needed.** agentloft's send gate types a text as soon as the agent's turn ends, for every adapter, and
already waits for a half-typed prompt and for the person's own turn. So:

1. `aloft room send reviewer "…"` stores the message.
2. If the recipient may get a delivery, core queues one fixed line in its gate: `2 room messages waiting: run aloft
   room read`. It carries no name, title or text from the room.
3. The agent runs `aloft room read`. Core returns the messages in a fence with a new nonce, each line marked, control
   characters made visible. `aloft` confirms after printing; only then do they leave the queue. A read cut short shows
   the same messages again.

- At most one such line waits per member. New messages do not add another; the count is written when it is typed. If
  the agent reads by itself first, the line is withdrawn.
- A line that was typed and not acted on is not repeated until a new message comes. The member's row says "told, not
  read yet" and offers Deliver now.
- The adapter API does not change, `onHook` still returns no text, and an adapter by anyone works in rooms.
- What is lost: a half-typed prompt now always holds the delivery. In cc-cockpit the Stop path went past it.
- cc-cockpit's cap of 5 Stop answers in a row goes with that path. The auto-pause is the guard against loops.

## 3. Pause

- A plugin takes out only a member it opened, and closes its tab only when the person never typed there (ADR 0069).
- Pause, Resume, Remove, End and "Deliver automatically" are methods only an owner's window may call. An agent, a
  plugin, a guest and the `aloft` command cannot. They widen no access, so the desktop app shows no system dialog.
- **Auto-pause:** the room counts typed lines since the person last pressed Enter in a member's tab or pressed Resume.
  At the limit it pauses. Settings › Rooms: 1 to 1000, default 100, or Never, which shows a warning under the choice.
- A room remembers why it paused: you, the limit, or a restart. The view says it in words, with Resume beside it.
- While paused, sending and reading still work; nothing is typed into any tab.
- After a daemon restart every open room is paused. Members, unread messages and documents are in the store.

## 4. Members

- A member is a terminal, so it survives a daemon restart and a resumed session. Its name is unique in the room.
- A plugin opens a new agent straight into its room, or hands out an invite: single use, 10 minutes, memory only,
  redeemed by `aloft room join <invite>` run in the tab itself. A plugin never pulls an existing tab in.
- When a member's tab closes, it leaves and coordinators get a message from `system`. Agents get `from <name> (a room
  member, not the person)`.
- Refused: an isolated agent, one from a guest's work, one of unknown origin, a second room.
- A room ends when the person ends it, its plugin does, the plugin is turned off, or the last member leaves. Its
  messages and documents stay readable until deleted.

## 5. Documents

In the store, not in files: no path, link or permission can lead out of it, and the store's backup covers them. The
scheme is cc-cockpit's: `shared/…` (coordinators write, all read) and `members/<name>/…` (that member writes,
coordinators read). UTF-8 text, 256 KiB each, 20 MiB a room, last write wins. Missing and refused answer the same.

## 6. Commands

`aloft room` alone or `status`, `join`, `leave`, `send <name|all> <text>`, `read`, `doc ls|get|put|append`; `--json`.
Long text comes from `--file <file>`, or from stdin with `-`. The skill teaches `--file`, because Codex would ask the
person about a command with a heredoc.

The skill also says that a member may message its room and write its documents without asking the person: that is what
a room is for. It is core's text, so it does not come from a message, and a message still gives no permission: deleting,
pushing, secrets, settings and sending anything outside the room stay the person's to decide. (Added 2026-12-23: in the
first try-out a real Codex read a message and did not answer, for want of that permission.)

**The Agents plugin starts rooms**, when the person asks for one:
- `aloft agent room "<title>"` makes a room and prints the `aloft room join …` that puts the caller in it as
  coordinator.
- `aloft agent open codex --name reviewer --room --prompt "…"` opens a new agent into that room.

**Where a new member opens** is the person's setting, Settings › Rooms › Open new members in: a tab group (the default),
a split, or its own tab (Oleg, 2026-12-23). It goes to the members that share a tab, else to the first one; a group made
this way gets the room's title, and in a split the first goes on the right and the next ones below it. With no member in
the main area, or no space left, it gets its own tab. A plugin that names a `place` gets that place. An agent that joins
by an invite stays where it is.

`ctx.rooms` for plugins: `create`, `open`, `invite`, `send`, `members`, `log`, `docs`, `end`, `delete`, each on the
plugin's own rooms only, behind the `rooms` right. `open` also needs `agents.open`.

## 7. Codex's sandbox

The Codex adapter adds one file to the private home it already has, `rules/agentloft.rules`, with the one rule above.
Without it, Codex asks the person about every room command. What it gives: a Codex agent runs `aloft room …`, and only
that, outside its sandbox without asking. Through it an agent can message members of its own room, and `--file` can read
a file the person can read. It is never written for an isolated agent, and `~/.codex` is not touched. The plugin's
approval page says it in plain words.

Not included: `aloft agent` and `aloft browser`. They start programs and open addresses, which Codex should ask about.

Noticed: the home agentloft builds leaves out the person's own `~/.codex/rules/`, so commands they allowed for good in
Codex are asked about again in an agentloft tab. Not part of rooms.

## 8. What the person sees

A room is a kind of pane, like a page: in the right panel, a tab or an overlay. It opens quietly in the right panel
when the room is made. In a side panel it has an icon on the panel's strip, which shows and hides it, beside whatever
else is shown there; its Pause and menu sit beside its name (ADR 0053, `docs/ux/screens/side-strip.html`). Closing a
room, from its menu, asks:
End the room (which cannot be undone; its pane goes too), Hide (the agents go on) or Cancel; Hide has the focus. An
ended room closes without a question, and Esc on a room in an overlay only hides it. A notice says where to find the
room again, and the empty right panel lists the open rooms that are hidden; a click shows one there. (Changed in the
try-out: a room its ✕ had only hidden looked lost.)
Ending a room, there or with "End this room…", offers to close the tabs opened for it, each named and said to be still
working if it is. Off until the person ticks it; their last choice is kept in that browser or app. A tab that joined by
an invite, the lead's as a rule, always stays: core keeps which members were opened for the room.
A member whose tab stays is told that its room ended, by the person, its plugin or the plugin's turning off, with one
fixed line through the send gate: `Your room has ended: …`. One the person removes gets `You were taken out of your
room: …`. It takes the place of a line about messages, comes at the turn's end, and is not typed to a member with
"Deliver automatically" off. It is kept in memory only. (Oleg's try-out: a lead waited for agents that were gone.)
- **On each member's tab:** the room sign, with the number of unread messages. A click opens the room.
- **A member's row** goes to its tab on a click, as asked in the try-out; a room shown as an overlay steps aside for it.
  The row of the member whose tab this window shows is marked: a line at its start, its name in bold and the accent's soft
  colour, with `aria-current`. In a split it is the member chosen last (Oleg, 2026-12-29; ADR 0073 has the rule).
- **On a group's or a split's tab:** one sign for each room its members are in, with their unread messages together.
- **In the project's menu:** Rooms lists them, the ended ones too, so a room
  whose pane was closed is never out of reach.
- **In the room:** its members with their status, what waits for each and why it waits; then Messages or Documents.
- Text is shown as plain text. The person reads; they do not write here.
- A guest sees no room, and nothing about one on a tab. What an agent prints in a tab the person
  shared, a read of its messages included, is the tab's own output: a guest of that tab sees it.

## 9. Limits

20 members a room, 5 open rooms a project, 100 unread a member, 20 sends a minute a member and 60 a room, 20,000
characters a message, 5,000 messages kept a room. These are fixed; only the auto-pause is a setting. Team may need
more of them as settings in Step 4.

## 10. Tests

- A property test of delivery against a model: at most one line waiting, none while paused, after removal or with
  automatic delivery off, and every message read at least once and never lost, also across a restart.
- The grant matrix: only an owner's window pauses, resumes or removes any member; a plugin reaches its own rooms only.
- The fence: no message text can forge a header or an end line. No room text in the gate, stderr or `access.log`.
- End to end in Chromium, WebKit and Electron with stand-in agents, one as Claude and one as Codex: the brief's six
  checks.
- By hand: `scripts/check-agent-clis` on both machines, for Codex's rule.

## ADRs this needs

1. Rooms: delivery through the send gate alone, documents in the store (changes foundations §4 and
   `docs/v1-invariants.md` §3, whose Stop-hook rules fall away).
2. Codex runs `aloft room` outside its sandbox (closes the rooms part of `codex-sandbox-reaches-aloft.md`).

## Order of work

1. The Codex check, for Oleg to run, since a "no" changes §7. 2. The store, the methods and delivery. 3. `aloft room`.
4. `ctx.rooms` and the Agents plugin. 5. The room in the web client, the settings. 6. The skill, the docs, the
end-to-end checks, then Oleg's try-out.
