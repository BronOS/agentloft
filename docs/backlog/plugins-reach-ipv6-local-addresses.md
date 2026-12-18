---
worth: yes
where: docs/spikes/step-3.3-deno.md (S2c), ADR 0026
added: 2026-12-17
---
# a plugin with a net grant can reach IPv6 local addresses

A plugin host's deny list covers loopback and the private IPv4 ranges, and Deno checks those again after DNS. For IPv6
it takes only single hosts: `[::1]` is denied, but the local ranges `fc00::/7` and `fe80::/10` cannot be given as
ranges in Deno 2.9.9. A plugin allowed `example.com` whose name resolves to a unique-local or link-local IPv6
address reaches that address, on a machine that has such a route.

Decided in the Step 3.3 design (D16): accept it for 3.3 and close it with a fence outside Deno. Options seen so far: an
OS-level rule for the host's process, giving a plugin host no IPv6 route, or sending every plugin connection through
the daemon (rejected for 3.3 as more than the IPv4 case needs). Check first whether a later Deno accepts IPv6 ranges
in `--deny-net`; then it is one line in the flags function and a row in the spike.
