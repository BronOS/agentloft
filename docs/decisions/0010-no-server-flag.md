# 0010. No server flag: each rule keys on something principled

Status: accepted (2026-12-15, open questions round)

## Context
cc-cockpit's "server mode" was one flag, decided once at start, that changed approvals, tab toggles, invites, the
secret store, notices and keep-awake. agentloft has no server mode: a server is a daemon with no desktop attached.

## Decision
No flag, and no "headless" flag. Each rule that differed keys on something else:
- Approvals, plugin tab toggles and guest invites from a browser: any owner device. Widening access stays trusted
  device only; guests never Allow (they may only Deny).
- Secrets: an install-time setting `secrets: keychain | keyfile` (desktop installer: keychain, headless package:
  keyfile), never decided by the keychain's state, switched only by `aloft secrets migrate` from the local shell.
- Notices: every connected owner client (native in Tauri, in-page in a browser) plus the log.
- Keep awake: a setting "Keep this machine awake": never, while agents are working (default), or always (servers).
  The daemon owns the holds with per-hold counting; the person's manual toggle is one more hold.

## Alternatives
- v1's behaviour: one flag decided at start and passed in.

## Consequences
No service can disagree about "is anyone at the screen". A server is configured by settings at install, not by how it
was started. Foundations §1 and §2 carry the rules.
