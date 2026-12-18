---
worth: later
where: daemon/src/plugins/registry.rs:957
added: 2026-12-18
---
# a bundled plugin that is also linked is refused when it starts

Linking a folder inside the bundled root (`<daemon's folder>/plugins/agentloft.<name>`) reads its manifest as a
bundled one, so the reserved `agentloft.` id is accepted (`handlers/plugin/manage.rs`, `link`). A linked folder is
read again at each start, and that read passes `bundled: false`, so the same manifest is then refused for its id and
the backend does not start.

Found by the code review of Step 3.3 and left: no bundled plugin exists yet, and only a developer of one would link
it. What settles it: the first bundled plugin (Step 4). The fix is to carry the same "is it in the bundled root"
answer into the start's read.
