---
worth: later
where: protocol/src/methods/terminal.rs
added: 2026-12-16
---
# `terminal.exit` duplicates what `terminal.changed` carries

A run's end is sent twice: `terminal.exit` (code) and `terminal.changed` (the tab's `state: exited { code }`). Clients
must handle both, and the sync rule needs a special case for `terminal.exit` (it always passes the seq filter). Fold it
into `terminal.changed` and drop the topic. Step 3.2, with the desktop client, so both clients change once. Left over
from Step 3.1 (T6).
