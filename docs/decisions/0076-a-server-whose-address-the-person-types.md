# 0076. A server whose address the person types

Status: accepted (2026-12-29; the owner approved the design in `docs/design/022-inbox/design.md`). Adds to ADRs 0026 and 0027.

## Context
Secretary sorts mail with a model that runs on a computer at home. ADR 0026 refuses a plugin every private address, whoever wrote it in, and
that is right for what a plugin chooses. Here the person chooses.

## Decision
A new type of setting, `server`: one `http` or `https` address, maybe with a path. The manifest names it in `net` as `$setting:<key>`, and
saving it is a grant like a folder's: in the daemon's words, and from a desktop window with the system's own dialog.

- **The daemon makes the request** (`ctx.net.server`), and Deno's flags do not change: the backend itself still reaches nothing private.
- **The grant is the origin**: scheme, host and port. A path stays under the saved one. A redirect is the answer and is not followed. The name
  is looked up once a request, and that address is checked and connected to.
- **Refused always**: agentloft's own ports on this computer (it would be asked as somebody local), and link-local, unspecified and multicast
  addresses, where a cloud's metadata service answers. This computer's other ports are allowed: a model often runs there.
- **Little is sent**: a `GET`, or a `POST` of JSON, and one secret setting as a bearer key, put in by the daemon.
- **Never for a guest's cause** (`net.server` is a capability of its own).
- Another plugin type or an update that adds such a setting asks again: it has its own line in the approval.

## Alternatives
- The address in Deno's allow list: its deny list for private addresses wins over it, and would have to be opened for everything.
- A `host` setting that takes private addresses: plugins that have one today would get more than was approved.
- Any private address after one yes: a plugin could then look around the person's network.

## Consequences
Over plain `http` others on the network can read what is sent; the question says so. A name the person typed may later lead elsewhere, by
their own DNS. A plugin may ask every path of that server, not only a model's. The answer comes whole, not as it is written.
