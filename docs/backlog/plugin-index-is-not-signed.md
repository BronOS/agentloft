---
worth: yes
where: ADR 0030
added: 2026-12-17
---
# the plugin index is not signed

The index is a JSON file in a public git repo, fetched over `https://` and treated as untrusted: an approval reads
the manifest of the fetched commit, never what the index says. So a forged or tampered index cannot change what the
person approves. It can still offer an entry that points at another repo, hide an entry, or revoke a plugin, which
stops it with a notice.

Decided with the Step 3.3 design: sign the index before agentloft goes public. To settle then: what is signed (the file
or the commit), where the public key lives (in the daemon's build), and whether revocations need the signature while
listings do not. v1's rules for the index repo's own CI (v1-invariants §7) apply to that repo.
