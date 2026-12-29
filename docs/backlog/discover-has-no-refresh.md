---
worth: soon
where: client/src/settings/plugins/Discover.tsx, daemon/src/handlers/plugin/manage.rs
added: 2026-12-29
---
# Discover has no way to read the index again

The daemon keeps the index for a day (`INDEX_EVERY_MS`). Discover shows when it was checked, and offers only Change…, so a plugin listed
today may show tomorrow. Oleg looked for a refresh after Team was listed (2026-12-29).

The protocol has it already: `api.indexList(true)` fetches again, and `round` in `useIndex` asks for it after the address changed. Wanted: a
"Check now" beside the time, busy while it fetches, that keeps the list on show when the fetch fails and says why.

Discover also leaves out what is installed, a linked folder too, with no word of it by name: a search for an installed plugin says "No plugin
matches". It could say that it is installed, with a link to its page.
