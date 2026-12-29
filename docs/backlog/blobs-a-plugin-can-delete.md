---
worth: later
where: sdk/src/plugin/handles.ts
added: 2026-12-29
---

# A plugin cannot delete its blobs

`ctx.blobs` has `put` and `get`. A blob goes an hour after it was put, at a stop of the daemon and with its plugin, and not before.
Gmail puts a mail's pictures there, so after Sign out they stay on the disk, in the daemon's own folder and under names nobody has,
for the rest of that hour. The mail itself is gone at once.

`ctx.blobs.delete(ref)`, for the plugin that put it, would close that: Gmail then deletes them at Sign out and when a mail is let go of.
It is an addition to API 1.0, so it needs a line in `protocol/src/plugin/since.rs`, `pnpm -C sdk api` and the dev release built again.
