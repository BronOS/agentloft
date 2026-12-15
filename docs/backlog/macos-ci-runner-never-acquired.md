---
worth: yes
added: 2026-12-15
---
# the macOS CI job never gets a GitHub-hosted runner

On every push of 2026-12-15 the `test (macos-latest)` job failed after 15 minutes with "The job was not acquired by
Runner of type hosted even after multiple attempts", while Linux ran. Likely the account's macOS minutes or spending
limit for a private repo. macOS was checked locally instead.
