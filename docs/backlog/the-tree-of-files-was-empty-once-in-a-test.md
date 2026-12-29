---
worth: later
where: client/e2e/goals/32-files-elsewhere.spec.ts:69
added: 2026-12-29
---
# the tree of files did not list a folder within 10 s, once

In the full Chromium run before 0.6.0, "HTTPS from a proxy" waited 10 s for the row `docs` in the tree and did not get it. It passed 50
times when repeated, also with 8 at a time, so the cause is not known. The daemon had not refused the panel (it would have printed "has no
panel in"). The test makes `docs` right after it adds the project, so one guess is a folder made between the tree's first look and its
watch. What would settle it: a trace of the next time it fails. If it is the watch, a person could miss a new folder until they reload.
