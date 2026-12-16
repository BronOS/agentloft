---
worth: before remote devices
where: daemon/src/access.rs, daemon/src/audit.rs
added: 2026-12-16
---
# owner devices reach access.widen through a terminal tab

Any paired owner device can open a terminal tab, then pair more devices from it in one of two ways:
- `aloft open` with `AGENTLOFT_TOKEN` unset, which reads as the local shell;
- reading `local-token`, the trusted device's own credential.

So "trusted device only" is not a boundary while devices run commands as the person's user. The same reach can push
an older kept line out of `access.log` (many invites made and revoked fill the kept half, and the next rotations drop
the oldest), or simply edit the file.

Nothing is exposed in Step 3.1, where every device is a browser on this Mac. It must be settled in Step 3.6, before
any device pairs from another machine. The options and the open question are in ADR 0021.
