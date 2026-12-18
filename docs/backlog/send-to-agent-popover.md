---
worth: yes
where: docs/decisions/0025-plugin-api-1-0.md
added: 2026-12-17
---
# send to agent: the API is frozen, the popover and the gate are not built

API 1.0 holds the calls (`sendToAgent` in a page, `ctx.views.onSendText` and `onSendOutcome` in a backend, the
outcome of ADR 0016), so Step 4's plugins can be written against them. In Step 3.3 nothing answers them: there are
no agents yet, so no send gate and no confirm popover (D10).

Step 3.4 (agents) builds both: core's popover over the view (core's dialog, armed after a moment, never the
plugin's), the text through the send gate, and the outcome back to the caller. Until then a call answers
`unavailable`. The mock-up for the popover is part of 3.4's UX work.
