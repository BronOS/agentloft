---
worth: yes
where: daemon/src/plugins/registry.rs, daemon/src/handlers/plugin/manage.rs
added: 2026-12-18
---
# a moved tag is not noticed, and no update is announced

ADR 0030 pins an install to a tag and its commit ("the tag's commit must equal the pin"). For a tag staged again
the check is not built: a fetch passes no pin, `tag_moved` on a plugin's row is never set, and nothing compares an
installed plugin with a newer entry of the index. The protocol fields stay (`PluginInfo.tagMoved` and `update`),
always absent, so the screens show nothing false; the sentence in the "From git" dialog that promised the check was
removed.

What it lets through today: a repository owner moves `v1` from one commit to another with the same version and the
same capabilities. Staging that tag again reads as "nothing new", and approving installs the new code without a
word about the move.

To build: pass the row's commit as the pin when the same origin and tag are staged again, and either refuse or
stage with a flag the approval dialog must show; check installed tags on the daily index refresh and fill the two
fields, which the client's screens already read.

2026-12-30: Oleg looked for the update of Vault and SSH on his work Mac and found no way to it. Discover says only that they "are installed", also when
the index has a newer version, and nothing says that "Add a plugin › From a git URL…" with the new tag is the way to update. So the notice of an
update is the first half to build: compare `source: index` rows with the index at each refresh (Check now included) and fill `PluginInfo.update`; the
"Update ready" notice, its button and the badge in Settings are there and wait for it. A plugin once updated by a git URL is a `git` row: the
notice should come for it too when the index lists its repository.
