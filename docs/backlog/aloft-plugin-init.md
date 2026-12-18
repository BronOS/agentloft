---
worth: later
added: 2026-12-17
---
# `aloft plugin init`: a starting folder for a new plugin

A command that writes a minimal plugin (a `plugin.json`, a backend that calls `definePlugin`, one view page importing
the SDK from its major's path) into a folder, ready for `aloft plugin link`. It came up while the host library and the
SDK were being specified and belongs to no part of the Step 3.3 build.

Not decided: whether it is worth a command at all. The test plugin in `plugins/` and the SDK's guide may be enough
for Step 4's authors, who are us. What would settle it: the first plugin written by someone who did not build the
runtime, or the second time one of Step 4's plugins is started by copying the test plugin and deleting most of it.
