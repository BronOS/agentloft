# 0034. An agent keeps whose work started it, for the terminal's life

Status: accepted (2026-12-20, Step 3.4 design; Oleg's D4, with the lead's D23, D32, D34 and D37). Amends ADR 0024:
a guest's cause no longer ends with one handler when an agent carries it. Adds to foundations §2 and §4.

## Context
ADR 0024 made a guest's cause last while its handler runs: work left behind acts as the plugin, or is refused. An
agent is different. It runs for hours, it acts by itself, and through a plugin's command it reaches the plugin's
grants. If an agent started from a guest's work became an ordinary agent once the start was answered, a guest would
reach the owner's rights through it.

Two more holes had the same shape. `aloft` run inside a terminal without the token in its env (a CLI that scrubs
names holding `TOKEN`, as Codex does by default) read as the local shell, which is the owner. And a guest received
`TabInfo.agent` whole, through the projection's `..tab.clone()`.

## Decision
- **The grant carries the origin**: `Grant::Agent { terminal, project, isolated, origin }`, with `origin` one of
  `Owner`, `Plugin`, `Agent(terminal)`, `Guest { guest, access }` or `Unknown`. It is stored with the claim and kept
  across restarts. `isolated` is true unless the origin is the owner's, a plugin's or a non-isolated agent's.
- **It never widens.** An agent started by an agent, or by a plugin acting for an agent, copies that agent's origin
  when it is a guest's or unknown, so a guest's work never becomes the owner's. A claimed tab whose origin is not
  known is `Unknown`, isolated; nothing defaults to the owner.
- **An isolated agent** gets no `overlay.open` and no frame edits (an overlay runs a program outside every sandbox).
  An `Unknown` origin is also refused plugin commands. A guest-origin agent's plugin commands carry that guest's
  cause for the terminal's life: `From.guest` is set, they reach only plugins in that guest's closure, read live at
  each call, and they are refused (`revoked`) once the guest is gone.
- **It starts only isolated**, through the adapter's isolated mode, and only in a folder the agent's own config
  trusts (ADR 0035). It never resumes on its own after a restart; the owner's Run again resumes it, still isolated,
  refused if the guest was revoked.
- **A token-less `aloft` inside a terminal is that terminal's agent.** On the local socket, a hello with no token is
  placed by its process (`SO_PEERCRED` on Linux, `LOCAL_PEERPID` on macOS), first match wins: the daemon's own process
  is outside; an unreadable one is nobody; a controlling terminal that is a live run's pty, or a session that is a
  live run's, is that run's agent; then the ancestry, at most 64 deep: a live run's leader is its agent, the daemon
  or an unreadable step is nobody, reaching pid 1 is outside. Outside is the local shell; nobody is refused. This is
  containment, not a sandbox: a process that double-forks out of the session escapes it.
- **`agent.hook`** is answered only for an agent, isolated or not, and only about its own terminal; every other
  principal is refused, the owner included.
- **A guest sees** an agent tab's agent, label, mark, model and status, and nothing else: the projection is built
  field by field (no `..clone()`), so a new field does not compile without a decision. Never the session id, the
  title a hook set, the reply, the isolated chip or the reason (`why`).

## Alternatives
- **A cause per handler, as ADR 0024** (not chosen for agents): the agent's later acts would be its own, wider than
  the guest's.
- **A stub origin of the owner until the claim is wired** (not chosen): it would grant guest-started work the owner's
  reach during the build.
- **The token through the CLI's config** (not chosen for Codex): its config is read by the model's tool commands,
  and the other ways hand the person's secrets to them or write the token to disk. The peer rule covers it.

## Consequences
In Step 3.4 guests only read, and a call with a guest's cause starts no agent at all (`GuestCause`), so the guest
origin is reached only by daemon unit tests (`a_guest_origin_never_launders_into_owner`,
`a_guest_started_agent_s_command_carries_the_guest`, `a_revoked_guest_s_agent_is_refused`); goal 27 shows every way a
guest could start or steer an agent refused. Write guests bring the entry into it. The grant property test's oracle
carries the origin. A process the daemon started outside a live run (a plugin's program) that drops its token is
nobody, never the owner.

The peer rule is containment, not a boundary. A program in a terminal that double-forks out of its session (or runs
`setsid nohup`, or starts a tmux server in the tab) is adopted by the system, so its `aloft` without a token is the
local shell: the owner, pairing a device included. And `<data>/local-token` is readable at the person's uid and signs
in as the owner. An agent that runs shell commands can act as the person in agentloft, as it can on their machine;
isolated mode and the CLIs' own sandboxes are the boundary. On Linux the daemon as subreaper would close the double
fork (backlog: `linux-subreaper-for-the-peer-rule`).
