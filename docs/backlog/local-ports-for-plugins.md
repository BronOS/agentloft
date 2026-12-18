---
worth: later
where: ADR 0026
added: 2026-12-17
---
# plugins cannot reach a local port

API 1.0 gives a plugin no way to talk to a server on this machine: loopback is always in a host's deny list, and a
deny wins over an allow in Deno as far as the spike measured. Dropping the loopback deny for one port would reopen
the hole it closes (an allowed name that resolves to loopback).

The shape decided for later: a minor version adds local ports relayed through the daemon, if a plugin needs one.
Nothing in Step 3.3 does. What would settle its value: the first plugin that needs one (an LM Studio entry was in the
Discover mock-up and was taken out for this reason), and whether the Browser's proxy (Step 3.5,
ADR 0013) already gives the relay. A suggestion, not decided: the port is one the person names in the plugin's
settings, a grant at save as in ADR 0027.

The same holds for a device on the local network (a camera or a NAS at `192.168.1.5`): the private ranges are in
the deny list, and a manifest's `net` entry must be a host name, so an address is refused at install. Whether a
plugin may ever reach one is the owner's decision, not made (2026-12-18); the same grant at save would fit it.
