---
worth: later
where: daemon/src/state.rs (agent tokens)
added: 2026-12-16
---
# Run again leaves the old run's agent connections open

A run's agent token is forgotten when the run ends, but a connection that the old run's program opened with it stays
connected after "Run again". In Step 3.1 an agent holds only `connected`, so it can do nothing with that connection.
It matters in Step 3.4, when agents get rights: the agent identity needs the run in it, and a run's end should close
its connections. Raised by the security review of Step 3.1 (N3s, run 011).
