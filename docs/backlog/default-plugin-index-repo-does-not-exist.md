---
worth: yes
where: daemon/src/domain/settings.rs:70
added: 2026-12-18
---
# the default plugin index, `github.com/BronOS/agentloft-plugins`, does not exist yet

The daemon's default index address is `https://github.com/BronOS/agentloft-plugins` (ADR 0030). The repository has
not been made, so on a new install Discover says the index could not be read, with the address and that it may
not exist or be private. Installing from a git URL or a linked folder does not need it.

To do before plugins are offered to anyone: create the public repository with an `index.json` of the shape ADR 0030
gives (`{ version: 1, plugins: [], revoked: [] }` is a valid empty one), and decide who may merge to it, since the
index is not signed (`plugin-index-is-not-signed.md`).
