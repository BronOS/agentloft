# Brief: rooms

Status: draft, not agreed with Oleg yet. Not a design: what and why, never how. The second half of Step 3.5.

## Problem

Agents working on one thing need to tell each other things and share documents while the person is elsewhere.
Today an agentloft agent can only type a text into another agent's tab (`aloft agent send`): there is no group, no
shared document and no record. cc-cockpit has rooms, and its Team plugin runs on them. In use they showed problems:
- a room pauses itself after 100 deliveries, a fixed number, so a team stood still while Oleg was away;
- a paused room did not say why, and a browser view showed no way to resume it;
- after an app restart, restored tabs were recorded as having left;
- only Claude tabs can be members.

## Who it is for

- Agents, Claude Code and Codex, in one room together.
- The person, who sees what is said and can stop it.
- Plugin authors: Team (Step 4) is built on this.

## Goals

- A plugin makes a room; agents join with a single-use invite, and one agent is in at most one room.
- `aloft room`: status, join, leave, send to one member or all, read, and the shared documents (list, get, put,
  append). Coordinators write the shared documents and read every member's own.
- An agent learns only that messages wait, and reads them itself. They are marked as another agent's words, not the
  person's.
- The person's typing comes first: a half-typed prompt is never pasted into.
- The person sees each room: its members and their status, what waits for whom, its messages and documents.
- The person can pause, resume, remove a member and turn automatic delivery off for a tab. No agent or plugin can.
- The auto-pause limit is a setting, 100 by default. It can be turned off, with a warning of what that risks.
- A paused room says why it paused and has Resume right there, in the desktop app and in the web client.
- After a daemon restart the members are still members, no message is lost, and the room waits for Resume.
- A way to use a room before Team exists: the bundled Agents plugin can start one, so the person can say "open a Codex
  tab and work on this together in a room".

## Non-goals

- Team itself: roles, tasks, its panel and exports (Step 4).
- The person writing in a room as a member. They talk to an agent in its tab.
- Rooms across projects or machines.
- Guests in rooms. They neither see nor join one.
- Versions of documents.

## Constraints

- Foundations §4, ADR 0016 and `docs/v1-invariants.md` §3: pull only, one-time fences, a read confirmed before a message
  leaves the queue, identity from the connection and never from what is typed.
- Delivery goes through the send gate that exists (ADRs 0033, 0036, 0039).
- The adapter API gains a way to notify an agent, and `ctx.rooms` opens to plugins. Both are additions to plugin API
  1.0, made before its release is cut.
- An isolated agent, or one from a guest's work, joins no room.
- Loops cost money: sends per minute, waiting messages, members and rooms stay capped.
- The screens follow `docs/ux/`; there is no mock-up of a room yet, so one comes with the design.

## Open questions

For the design, not for Oleg unless one turns out to cost him something:
- How a busy Codex is told that messages wait, and whether its default sandbox lets it run `aloft room`
  (`docs/backlog/codex-sandbox-reaches-aloft.md`).
- Whether documents live in the store or in files.
- Where a room is shown: a panel, a tab or a mark on its members' tabs.

## Done looks like

On his own machines, Oleg:
1. asks Claude to work with a Codex tab in a room, and sees them exchange messages without his typing;
2. types half a prompt in a member's tab, and nothing lands in it;
3. reads the room's messages and a shared document in agentloft;
4. sets the limit low, sees the room pause and say why, and resumes it from the web client;
5. restarts the daemon and resumes the room with the same members and nothing lost;
6. removes a member, and it gets nothing more.
