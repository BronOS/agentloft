# Step 3.5, second half: rooms, what was built and how it was checked

Built on 2026-12-22 on the owner's Linux machine, on the branch `design/016-rooms` (on top of `design/015-browser`), by
one Claude session without a team. The owner approved the brief, the design with its mock-up, and the rule that lets
Codex run `aloft room` without asking. The try-out is still to come.

## What was built

The design is `docs/design/016-rooms/design.md`, with ADRs 0044 and 0045.

- **Agents message each other** with `aloft room` and share documents. An agent is told by one fixed line through the
  send gate and reads the text itself, in a fence.
- **The person holds the brakes**: Pause, Resume, Remove, End, Deliver now, automatic delivery per member, and a limit
  on deliveries without them (Settings › Rooms). Every room is paused after a daemon restart.
- **A room is a pane** in the right panel, a tab, a split, a group or an overlay; members' tabs carry its sign.
- **Plugins make rooms** through `ctx.rooms`; an agent makes one with `aloft agent room` and opens others into it.
- **Core's own skill** tells every agent about `aloft room`.

Added after the mock-up: the project menu's Rooms list. Without it a room whose pane was closed after its end could be
neither read nor deleted.

## The reviews

Codex (`gpt-6.2-sol`, high) and a fresh Claude subagent reviewed the branch. `19f01a34` says what was fixed; the most
serious: a member whose program exited by itself stayed in its room. Not changed:
- A line can still be typed in the moment between a pause and its withdrawal, before the pause has answered. It holds
  nothing from the room.
- If the store fails just as a tab closes, its member stays in the room until a restart.
- Notices that a member left do not count against the room's sends a minute.
- `aloft room send --file` reads any file the person can, outside Codex's sandbox (ADR 0045).
- A guest of a shared tab sees the messages its agent prints there.

## Checks, on Linux only

On `19f01a34`, plus a change to one client test file (`Overlays.view.test.tsx`).

| Suite | Result |
|---|---|
| `cargo test` | 1759 passed, 1 ignored |
| clippy | clean |
| SDK | 242 passed, 1 todo |
| client unit | 743 passed |
| Chromium e2e | 338 passed, 9 skipped |
| WebKit e2e (podman) | 201 passed, 10 skipped |
| desktop unit, e2e | 65 passed; 49 passed, 1 skipped |
| bundled plugins | Claude 41, Codex 35, Latest reply 70 and 27, Agents 26 and 6 |
| `deno-host` | 57 passed |
| `scripts/test_check_agent_clis.py` | 59 passed |
| bench | gates pass: idle 18.4 MB, echo p99 0.39 ms, flood ping p99 0.23 ms |

## The first try-out, 2026-12-23

A real Claude Code made a room and opened a real Codex into it (`gpt-6.2-sol`, medium, no `--prompt`). Codex was told,
ran `aloft room read` and understood the message, but did not answer: its own instructions want authorization before it
sends messages, and the rooms skill named "sending" among the things to ask the person about. The skill now says that
messaging the room's members needs no further permission. The owner
then repeated it on Linux: the agents communicate in the room.

## Not verified

- Anything on macOS, and Safari itself (Playwright's WebKit on Linux only).
- That a real Codex session runs `aloft room` without asking: `scripts/check-agent-clis --only codex`, by hand.
- Real agents in a room, beyond the owner's try-out above: every automatic check used the stand-in, as the test agent. The design also asked for one run as
  Claude and one as Codex, and for a room in the desktop app; neither has a test yet.
