# 0021. Any owner device can widen access through a terminal tab

Status: superseded by ADR 0047, which takes the last option below (2026-12-24). Proposed 2026-12-16, Step 3.1 security
review. ADR 0023
takes the second option below for the desktop app's own windows only.

## Context
Foundations §2 gives `access.widen` (pairing a device, sign-in modes, binding beyond loopback, widening a guest) to the
trusted device only; other owner devices may only narrow. The grant table enforces exactly that: a paired browser's
`access.pairLink` is refused.

But every owner device may open a terminal tab, and a tab's program runs as the person's own OS user, on this Mac.
From a tab, a paired browser can reach `access.widen` two ways:
- `aloft open` with `AGENTLOFT_TOKEN` unset (`env -u AGENTLOFT_TOKEN aloft open --print`) connects as the local shell,
  which may widen. The child token only keeps a prompt-injected process from widening by accident (ADR 0011: "not a
  boundary").
- Reading `<data>/local-token` (0600, but the same user) gives the trusted device's own credential.

The same reach also covers the access log. An owner device can make many kept lines (invites made and revoked).
Kept lines past half the rotation limit move to `access.log.1`, and the rotation after that drops them, so an
earlier line about the device's own pairing can be pushed out. From a tab it can also simply edit or delete
`access.log`. The log is a record for the person, not a tamper-proof one.

In Step 3.1 this exposes nothing new. Every device is a browser on this Mac, and any owner device can already run
commands as the person's user, so widening from a tab adds nothing it lacks. (A pairing link redeems in any browser on
loopback, whatever its OS user, so a paired device may be another account's browser on this Mac.)

## Decision
Record that "trusted device only" is not a boundary while owner devices can run commands as the user. 3.1 keeps the
rule in the grant table as it is: it still stops a paired page from widening through the API by mistake or by a bug
in the client. The question is settled in Step 3.6, before any device can pair from another machine.

The options for 3.6, none chosen here:
- Tabs opened by an untrusted device run as a less-privileged user, or in a sandbox that cannot reach the daemon's
  socket or data folder.
- Widening needs a confirmation on the trusted device (a prompt there), whatever asks for it.
- Untrusted devices cannot open tabs that run commands. Watch-only, or only tabs the trusted device opened.
- Accept it: an owner device is the owner, and "trusted" is a guard against mistakes, not against the person's own
  devices. Foundations §2 would then say so.

The access-log question goes with it: whether the log should resist an owner device, for example append-only, kept
lines never rotated out, or a copy off this Mac.

## Alternatives
- **Fix it in 3.1** (not chosen): every option above changes what a remote owner device is, which is Step 3.6's
  design. In 3.1 it would guard against no one, since a browser on this Mac is the person at this Mac.
- **Drop the trusted-device rule** (not chosen now): it still blocks the API path, and 3.6 may keep it with one of
  the options above.

## Consequences
Until 3.6, no design doc or UI should present "trusted device only" as protection against another owner device. The
backlog item `owner-devices-reach-widen-through-a-tab` tracks it. A 3.6 decision supersedes this ADR and edits
foundations §2.
