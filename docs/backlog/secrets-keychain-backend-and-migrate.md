---
worth: yes
where: docs/design/foundations.md (§1, Platform: secrets), ADRs 0010, 0017
added: 2026-12-17
---
# the secret store has only the key-file backend

Foundations §1 describes two stores chosen at install (`secrets: keychain | keyfile`), a master key in the keychain,
"locked" after a denied prompt, and `aloft secrets migrate` to switch. None of it existed before Step 3.3, which
needed a store for `ctx.secrets` and the daemon's OAuth refresh tokens.

Step 3.3 builds the trait, a fake and the key-file backend (D26). Left for Step 3.6, with packaging: the keychain
backend, the install-time setting, the "locked" state reaching plugins, and
`aloft secrets migrate` from the local shell. Until then every install is a key-file install, including the desktop
app's: say so in its first-run notes when 3.6 changes it, since secrets then move.
