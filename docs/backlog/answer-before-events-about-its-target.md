---
worth: later
where: daemon/src/server.rs (the order of a response and the events its write emits)
added: 2026-12-17
---
# answer before the events about its target?

The daemon makes no ordering promise between a request's answer and the events its change emits. A program that ends at
once shows it: on one connection the wire carries `terminal.changed` (running), `terminal.changed` (exited), then the
`terminal.open` answer that names the terminal. A client that starts listening for a terminal after the open answers
misses its first events. One test was caught by this: the child-environment test in `sdk/test/qa/wire.test.ts`, now
listening before the open.

Today every client must keep an event it cannot place yet or take a snapshot; the sdk's `sync` does. A later step
could promise "the answer first, then the events about what it made" (queue the answer before the change's events,
as attach already does for its snapshot). That would make the late-listener pattern safe and the clients simpler,
at the cost of holding back the events until the answer is queued.
