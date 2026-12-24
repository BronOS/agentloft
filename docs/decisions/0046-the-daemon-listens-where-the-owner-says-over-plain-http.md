# 0046. The daemon listens where the owner says, over plain HTTP

Status: accepted (2026-12-24, Step 3.6; approved by Oleg with `docs/design/017-remote/design.md`). Replaces ADR 0013's
certificate pinned in a link for the daemon's own address, and the rule "beyond loopback only with HTTPS".

## Context
The daemon listened on loopback only. The owner wants to reach it from other computers and a phone, behind a proxy, a
tunnel or a router's port forward of his choice.

## Decision
- **Four settings**, changed while the daemon runs: listen address, port, allowed IPs, public URL. `localhost` is always
  served besides.
- **Plain HTTP, no TLS in the daemon.** HTTPS belongs to what stands in front. How the daemon is reached, and how safe
  that is, is the owner's choice: the screens state facts and give no warnings.
- **The front door knows its origins**: `localhost`, the public URL, and the numeric address a connection arrived at. A
  connection is *here* or *elsewhere*, each with limits of its own. Forwarding headers are never believed.
- **Changed only on the daemon's own computer**: through the desktop app's system dialog or a terminal. A window's
  approval names the settings it replaces and the new ones. Elsewhere, Save ends with the command to run. Any of the
  owner's clients may reset to localhost.
- A change cuts the connections from elsewhere that are older than it and that it no longer lets in.

## Alternatives
- **TLS in the daemon** (later, maybe): certificates and their renewal are a product of their own.
- **HTTPS required beyond loopback** (not chosen): it forbids a sound setup, a home network behind a proxy.
- **A guided set-up** (not chosen): it hid what is being configured.

## Consequences
Over plain HTTP a browser has no `crypto.randomUUID` and no clipboard API: the client does without. The daemon's traffic
is readable on the way unless something in front encrypts it.
