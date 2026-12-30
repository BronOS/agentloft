---
worth: yes
where: ADR 0076, daemon/src/plugins/keychain.rs, desktop/electron-builder.yml, scripts/build-release
added: 2026-12-17
---
# the keychain waits for a signed build

The keychain backend, `aloft secrets` and the locked state are built (ADR 0076), on the branch `keychain`. Left, once the Apple Developer
membership is active:
- sign the daemon, `aloft` and the app with a Developer ID, and notarise them (never sign the bundled Deno again: its sha256 is pinned);
- check on a Mac that a second signed build reads the key without a question, and what the question looks like when there is one;
- decide whether a new install on a Mac starts with the keychain, and say in `docs/remote.md` or the README what a backup then needs.
