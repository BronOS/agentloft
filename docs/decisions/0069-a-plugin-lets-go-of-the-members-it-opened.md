# 0069. A plugin lets go of the members it opened

Status: accepted (2026-12-29; Oleg approved the rule for the Team plugin). Changes one point of ADR 0044: removing a member was the
person's alone.

## Context
Team runs many agents in a room and lets some go before the end. A plugin could open an agent as a member and never take it out:
`terminals.close` refuses every agent's tab, and removing a member was the person's. A plugin also could not say in which folder a
member starts (a worktree each), nor start Claude Code in Code Mode, which is an environment variable.

## Decision
- `rooms.remove(room, name, { close })` takes out a member **the plugin opened** in its own room. One that joined by an invite stays
  the person's to take out. The coordinators are told, except the one whose own act it was.
- **It closes the tab only when the person never typed there**: no key in it, no dropped file, no text sent to its agent. Core keeps
  that with the tab, across restarts. From the check to the close no key goes in. Else the
  member is out, the tab stays, and the answer says so; so it does when an agent asked and the person moved the tab into a panel. A tab from before this version
  counts as typed in. A click, a scroll and a terminal's own replies are no typing; the answer to a permission prompt is.
- `terminals.close` still refuses an agent's tab. There is no such call for an agent outside a room.
- An agent tab opened in a folder starts there or not at all: when a worktree is gone, a restart leaves the tab stopped.
- `rooms.open` and `agents.open` take **`cwd`**, a folder in the project's folder with links followed, and **`mode`**, one of the
  named modes its adapter's `detect` lists. The adapter turns a mode into what its program needs, on a resume too. Claude Code has
  `code`. An isolated agent takes none.

## Alternatives
- **An `env` for `rooms.open`**, a closed list in core (not chosen): core would hold a variable of one agent's program. A free one
  would let a plugin change what an agent may do.
- **Leave out answers to a permission prompt** (not chosen): then "never typed" would rest on when the agent's hooks said it asked.
- **A folder outside the project** (not chosen): the person approved "start agents in this project".

## Consequences
A member whose permission prompt the person answered keeps its tab when it is let go; the person closes it. A mode is only as good as the
adapter's list: Claude Code's is always listed, and an older `claude` ignores the variable.
