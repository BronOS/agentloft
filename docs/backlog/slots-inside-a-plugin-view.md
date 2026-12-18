---
worth: yes
where: docs/decisions/0025-plugin-api-1-0.md
added: 2026-12-17
---
# slots inside another plugin's view are reserved, not built

The Inbox's port wants Calendar's agenda inside the Inbox's own view: a plugin view that hosts another plugin's view
in a slot it declares. API 1.0 reserves the manifest field (`hostsSlots`) and builds nothing: core would have to
compose frames inside a frame's host, and no goal of Step 3.3 needs it (conflict C7 of the 3.3 design).

Build it with Step 4's Inbox. It is additive (a minor). To design then: who sizes the inner frame, how the guest
closure of ADR 0015 counts the pair (a guest who may not see one must not see it inside the other), and that the
inner page gets its own ticket and channel, never the outer page's.
