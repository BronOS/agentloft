# 0059. The Files and editor plugins are on from the start

Status: accepted (2026-12-25; Oleg approved the Files design, `docs/design/020-files/`). Changes ADR 0030 for these
two.

## Context
A bundled plugin waits for an approval and is off in a project added later. Opening a file is part of the foundation,
and a click on a path that does nothing until something is approved is no foundation.

## Decision
`agentloft.files` and `agentloft.editor` count as approved with agentloft itself, and are on in every project, present
and new, until the person turns them off there or everywhere. The list of the two is in the daemon's code, never in a
manifest. An update of agentloft that widens what they may do says so in the plugin's page.

## Alternatives
- **The tree and the editor in core** (not chosen): decision D-3 keeps Files a plugin, and two plugins on the public
  API prove that API.

## Consequences
No other plugin, bundled or not, can ask for this.
