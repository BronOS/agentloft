---
worth: later
where: daemon/src/handlers/plugin/host_views.rs:126
added: 2026-12-29
---
# A change of a plugin's views carries no cause

`ctx.views.watch` tells a backend that a view was shown or closed, not who did it. A plugin that then fetches something does it as its own
work, also when a guest opened the view, so the rights refused for a guest's cause (`NOT_FOR_A_GUEST` in `daemon/src/access/tests.rs`) are not
refused there. A guest cannot say what is fetched, only when. Found by the review of `ctx.net.server` (ADR 0077). What would settle it: a
plugin guests may see that does something costly or private on such a change; until then it is a note in the ADR.
