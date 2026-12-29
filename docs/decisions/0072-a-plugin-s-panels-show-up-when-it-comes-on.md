# 0072. A plugin's panels show up when the person switches it on

Status: accepted (2026-12-29; Oleg asked for it before the next release). Widens ADR 0059, whose tree was the only panel placed by
the daemon.

## Context
A plugin with a panel (Team, Vault) said so nowhere but in the command palette. Somebody who installed one did not know that the
panel exists. Only the panels of plugins that are on from the start were placed; any other plugin had to open its own.

## Decision
- **When a plugin comes on in a project, the daemon places each of its views with the host `zone` there**, on the side its manifest
  names (else the right). It comes on by `plugin.enable`, by an approval that turns it on, or with a new project. Never a settings
  page, an overlay, a slot or a file view.
- **Quietly.** As a panel opened with focus `none`: a button on the strip, marked "new" until it is shown. It covers nothing, takes
  no keys, and the backend starts only when the panel is seen.
- **Only what comes on, and only where the plugin is on.** The daemon looks at that again as it places a view, so a plugin switched
  off at the same moment is left with none. An enable that changes nothing, a start of the daemon, a restart of the plugin and an
  update place nothing, so a panel that the person closed or moved stays so. A plugin that was on before this version gets nothing placed. Off
  closes a plugin's views, so on again places them again.
- **An update keeps the panels that are there, where they are.** It closed them before, and nothing would bring them back. Their
  pages load again from the new code, without what the old code said of them (a title, a badge). So does a panel that the plugin
  opened under a key of its own, or none, with its `params`. A panel that the new version adds is in the plugin's page only.
- **The placement's key is the view's id.** A plugin that opens its panel with that key gets the same panel, whoever is first.
- **A way back.** The plugin's page in Settings lists its panels, each with Show, which opens it in this project's window
  (`plugin.panel.open`: the capability `plugin.manage`, so only the owner's; refused where the plugin is off).
- **What a window has not seen is new.** A window keeps in the browser's storage which plugins' views it has seen. One that came
  meanwhile (Settings is another screen) is marked, and does not open its side of the window. A browser that never showed the
  project opens what its panels hold, as before.
- A panel that cannot be placed is logged and never fails the switch or the install.

## Alternatives
- *Each plugin opens its own, once per project.* So it was: each keeps a note of its own, the backend has to run, and most would
  forget it.
- *Open the panel, not only its button.* It takes room from the agent for something that the person may not want.
- *A notice "Team has a panel".* It is gone when it is needed; the button stays.
- *Show through the plugin's palette action.* Not every plugin has one, and it starts the backend.

## Consequences
A plugin that opens its panel itself once per project, by a note of its own, does it also after the person closed the placed one,
if its backend had not run until then. The guide says to leave the opening to agentloft. A placed panel has no `params`, and the
manifest's title until the backend sets another.
