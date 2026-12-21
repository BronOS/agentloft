# An isolated agent drives agents it opened itself

`aloft agent` (the bundled `agentloft.agents`, D67 of run 014) refuses open, send and wait for an isolated agent (one
started in a folder its config does not trust, ADR 0035, or from a guest's work, ADR 0034). The reason: an agent an
isolated caller opens carries the caller's narrow origin (`Unknown` or the guest's), never `Agent(caller)`, so the
daemon's backstop (`agent_reaches`) could not tell "a tab this caller opened" from any other isolated tab.

Later option: keep the opener apart from the origin (an `opened_by` column beside `origin`), and let an isolated agent
reach only tabs whose opener is itself, both isolated. Worth it if people run teams in untrusted folders.

Found: 2026-12-21, by security-chloe reading D67 in run 014.
