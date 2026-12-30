---
worth: yes
where: ADR 0076, desktop/electron-builder.yml, scripts/build-release, scripts/build-app, .github/workflows/release.yml
added: 2026-12-17
---
# the keychain waits for a signed release

The keychain backend, `aloft secrets` and the locked state are built (ADR 0076), and the Developer ID certificate is on the owner's Mac since
2026-12-29. Two different builds signed with it read the same key without a question, in a throwaway home; an ad hoc build is refused. Left:
- the first signed and notarised app (`AGENTLOFT_SIGN`, `AGENTLOFT_NOTARY`); GitHub's Mac job has no certificate and still makes an unsigned one;
- the login service and an update of a real install with it;
- whether a new install on a Mac starts with the keychain; say in `docs/remote.md` or the README what a backup then needs.
