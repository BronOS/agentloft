---
worth: yes
where: aloft/src (the `aloft project` and `aloft plugin` commands)
added: 2026-12-18
---
# `aloft` cannot add a project or grant a plugin's folder setting

Reviewers and QA checking plugins on a test daemon in Step 3.3 had no `aloft` command for `project.add` or for
granting a plugin's folder setting (the grant normally comes from the settings dialog), so they wrote raw WebSocket
clients to set a test up. Each one re-learned the protocol.

To do: `aloft project add <folder>` and `aloft plugin grant <id> <setting> <folder>` (an owner's local socket only;
the grant keeps its own confirmation, as the dialog does).
