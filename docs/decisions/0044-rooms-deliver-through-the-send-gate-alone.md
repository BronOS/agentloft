# 0044. Rooms deliver through the send gate alone, and keep their documents in the store

Status: accepted (2026-12-22, Step 3.5; Oleg approved the design of rooms). Replaces the Stop-hook delivery that
foundations §4 and `docs/v1-invariants.md` §3 took over from cc-cockpit. ADR 0069 lets a plugin remove a member it opened.

## Context
In cc-cockpit an agent learned of room messages in two ways: an answer to Claude's Stop hook ("messages are waiting"),
and a line pasted into its tab. The first needs an adapter method that writes into the agent, a two-second handshake
and a cap of its own, and only Claude has it. Documents were files in a folder the daemon guarded against links.

## Decision
- **One way in.** Core queues one fixed line in the member's send gate: `N room messages waiting: run aloft room read`.
  It holds nothing from the room. The gate already waits for the turn's end, a half-typed prompt and the person's own
  turn, for every adapter.
- **At most one line waits per member**; the count is written as it is typed. If the agent reads first, the line is
  withdrawn. A line typed and not acted on is not repeated until a new message comes, or the person presses Deliver now.
- **Text enters only by `aloft room read`**, in a fence with a new nonce per read, and leaves the queue once `aloft` has
  printed it and said so.
- **The person holds the brakes.** Pause, Resume, Remove, End, Deliver now and "Deliver automatically" are methods of an
  owner's window alone. A room pauses itself after a set number of typed lines since the person's last Enter in a
  member's tab (Settings › Rooms, 1 to 1000, 100 by default, or never), and at every daemon restart.
- **Documents are rows in the store**, not files: no path, link or permission leads out of a room.

## Alternatives
- **Keep the Stop-hook path beside the gate** (not chosen): two paths to keep in step, for one CLI, to gain only
  delivery past a half-typed prompt.
- **Documents as files** (not chosen): every read and write would need the fence, and a backup of the store would miss
  them.

## Consequences
The adapter API does not change, and an adapter by anyone works in rooms. A half-typed prompt now always holds a
delivery; the room says so in the member's row. An agent opens a document with `aloft room doc get`, never with its own
file tools.
