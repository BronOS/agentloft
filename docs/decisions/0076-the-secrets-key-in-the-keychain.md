# 0076. The secrets' key in the Mac's keychain

Status: accepted (2026-12-29); not released yet. Carries out ADRs 0010 and 0017.

## Context
Every plugin's secrets are sealed in one file, and its key was a file beside it: a copy of the data folder opened them all. A
keychain lets a program read an item by the program's signature. An ad hoc signed build is a new program to macOS each time. Tried
on a throwaway keychain: a second build was refused what the first had put there. So every update would ask the person.

## Decision
- **The sealed file's first line says where its key is**: `agentloft-secrets-1`, the key file; `agentloft-secrets-2` and an id, the
  keychain's item of that id. One rename puts the secrets and that line in place, so a move cut off anywhere leaves a store that
  opens, and no setting can disagree with the file. An older agentloft finds a file it does not know: locked, and untouched.
- **A move makes a new key.** The old one opens nothing written from then on. It is deleted only once the new file is surely on
  the disk; in doubt both keys stay.
- **Only `aloft secrets migrate` moves it**, from the local shell (the capability `secrets.move`): not an agent, not a browser, not
  the desktop app's own page.
- **Only a build signed with an Apple certificate may use the keychain** (`anchor apple generic`). Another says why not.
- **The daemon never waits for the person.** The keychain is read on a thread of its own; after 2 seconds the daemon goes on with a
  locked store, which opens by itself once macOS has its answer.
- **Locked says why**: `asking`, `refused`, `missing`, `damaged`, on the Plugins page and in `aloft secrets`, with Try again.
- **Every install starts with the key file**, the desktop app's too. Whether a new install on a Mac starts with the keychain is
  decided once signed updates are shown not to ask.
- **A debug build has no keychain** but one a test names (`--plugin-test`, `keychain`), so no test reaches a person's.

## Alternatives
- A setting in the store or a marker file: two writes, and a crash between them locks the secrets out.
- Each secret an item of its own: as many questions as secrets.
- The data protection keychain (no questions at all): needs an entitlement with a provisioning profile, which a bare daemon
  binary cannot carry.
- Linux's Secret Service: a server has nobody to unlock it, and there is no Linux app yet.

## Consequences
A backup of the data folder alone no longer restores the secrets: they need the same keychain. It is no wall against an agent, which
can act as the person inside agentloft. Tried on
2026-12-29 with the owner's Developer ID, in a throwaway home: a second, different signed build read the key without a question; an ad
hoc build, and a program with the same certificate and another identifier, were refused.
