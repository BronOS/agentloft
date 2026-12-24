# 0047. A client is the owner, and keeps its own settings

Status: accepted (2026-12-24, Step 3.6; approved by Oleg). Settles and supersedes ADR 0021, by its last option.

## Context
ADR 0021 left open what a paired device may do, since it can open a terminal and so do anything the person can. And all
settings lived in the daemon, which stops making sense once one app has windows on several daemons.

## Decision
- **Daemon and client** are the two words people see; "device" is not used. A client is one browser or one desktop app.
- **An allowed client is the owner.** That only the daemon's computer changes the network settings or allows a client
  guards against a mistake or a script in a page. It is no wall against the owner's own clients, and the access log is a
  record, not proof against them.
- **Allow a client** (or `aloft link`) gives a one-time link. A new client is announced in the owner's windows with
  Remove beside it. There is no separate Disconnect.
- **How agentloft looks and which keys it takes belong to the client**: theme, light or dark, terminal font and size,
  cursor blink, close button's side, overlay size, keyboard scheme, keys for plugins' actions. The app keeps them for all
  its windows, a browser for itself. Everything else is the daemon's. A client with none starts from its daemon's.

## Alternatives
ADR 0021's others: tabs as a weaker user, a confirmation on the trusted device for everything, no command tabs elsewhere.
Each takes away what a client elsewhere is for.

## Consequences
The daemon still holds the moved settings, for a client that has none. Losing a client means using Remove.
