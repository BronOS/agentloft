# 0017. Secrets across updates; signed, one-click updates

Status: accepted (2026-12-15, open questions round)

## Context
v1 was ad-hoc signed, so the keychain ACL reset on every update and each update prompted; its update check was
notice-only.

## Decision
- **Keychain (H1):** one master key in the keychain, every other secret encrypted with it in a file (at most one
  prompt per update). Developer ID signing and notarization before the public release. An unanswered or denied
  prompt leaves secrets "locked" (plugins say so), never a silent fallback to another store.
- **Updates (H3):** signed, one click, never silent. An update waits until no agent is busy (or "update now"). The
  Tauri app and the daemon update together. Homebrew and deb installs get a notice and update through their package
  manager.

## Alternatives
- v1's behaviour: ad-hoc signing and a notice-only update check.

## Consequences
Release engineering owns signing and notarization. Updating the daemon still restarts ptys (ADR 0006).
Foundations §1.
