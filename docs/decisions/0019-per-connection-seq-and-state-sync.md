# 0019. Event sequence numbers per connection, and a snapshot by `state.sync`

Status: proposed (2026-12-15, Step 3.1 daemon core design). Refines §6 "One change model".

## Context
§6 said a client view's `hello` gets a snapshot of what its principal may see plus "the current sequence number",
then the changes in order, and that a gap means a fresh snapshot. Step 2 already numbers events per connection: each
connection's outbox gives its events `seq` from 1 with no gaps, assigned when an event is queued for that connection.
Step 3.1 adds the snapshot, and with it the question of which sequence a client compares against. A domain-wide
sequence (one counter for every change) was proposed for the web client.

A domain-wide sequence shows a guest gaps that are not gaps: every change it may not see (another project's tab, a
setting, a device) still takes a number, so a guest would resync on every hidden change, or the client would need to
know which numbers it was never meant to see. The outbox already filters per connection; numbering after the filter
keeps "a gap means you missed something" true for every principal.

## Decision
- **`seq` stays per connection:** from 1, no gaps, assigned under the outbox's queue lock after the grant check and
  the projection. An event withheld from a connection takes no number on it.
- **The snapshot is a method, `state.sync`**, not part of `welcome`. It answers `StateSnapshot { seq, me, projects,
  tabs, settings, access, recent }`, projected for the caller's grant by the same projection as the events, with `seq`
  the connection's last event number when the snapshot was taken.
- **No overlap:** the model takes the snapshot under its emit mutex (the mutex every write holds while it commits,
  updates memory and emits). So every event at or below `seq` is in the snapshot, and none after it is.
- **The client rule:** for the topics a snapshot covers (`project.*`, `tabs.changed`, `terminal.changed`,
  `settings.changed`, `access.changed`) the client applies only events with `seq` above the snapshot's, and holds those
  that arrive before the `state.sync` response until it has applied the snapshot. `terminal.size` and `terminal.exit`
  are always delivered (they follow an attach, not the snapshot). A gap in the stream, or a new connection, means
  `state.sync` again; never a guessed repair.

## Alternatives
- **A domain-wide sequence** (not chosen): false gaps for every principal that cannot see everything, a guest most of
  all, or a client that must be told which numbers to skip, which leaks that hidden changes happened.
- **The snapshot in `welcome`** (not chosen): a client could not ask again after a gap without reconnecting, and the
  welcome would grow with the state. A method also goes through the one enforcement point like every other read.
- **Two numbers per event** (connection and domain) (not chosen): the connection's alone answers both "did I miss
  something" and "is this already in my snapshot".

## Consequences
The model owns one emit mutex and takes snapshots under it, outside its data lock (the lock order in
`daemon/src/ports.rs`). `Outbox::seq()` reads the last number. A contract test runs writes during syncs and checks no
event lands on both sides of a snapshot's `seq`; the SDK's `client.sync()` implements the client rule and
`client.onResync` fires on a gap. Foundations §6.
