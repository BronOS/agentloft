# 0038. A copied config keeps the person's own hook trust

Status: accepted (2026-12-20, Step 3.4 build; the lead's D45, found by Oleg's `scripts/check-agent-clis` run). Amends
ADR 0037: the person's own hooks no longer come along untrusted into a Codex home. Adds to foundations §4.

## Context
ADR 0037 copies the person's `config.toml` into a home per terminal, byte for byte, and said their own hooks come
along untrusted, because Codex keys a hook's trust by the path of the file it sits in
(`[hooks.state."<folder>/config.toml:<event>:0:0"]`), and the copy has a new path. The real Codex showed what that
costs: with any trusted hook of the person's, it opens its full-screen "Hooks need review" picker before the composer.
The gate's first paste lands in that picker, and the person's own hooks stop running in agentloft's Codex tabs.

## Decision
- **Trust keys are re-rooted into the home.** When core copies a `.toml` into a home, each table key, at any depth,
  that starts with the copied file's folder plus `/` is renamed to start with the home's path instead. The folder is
  matched as given and by its real path (`~/.codex` may be a link). Values stay as they are, and nothing else in the
  copy changes; the person's file is only read.
- **Trust stays by content.** Codex's `trusted_hash` covers the hook's content, not its path, so exactly the hooks
  the person trusted at home stay trusted, an untrusted one prompts as it does at home, and agentloft grants nothing
  new. Not `--dangerously-bypass-hook-trust`, which core still refuses anywhere (ADR 0033).
- **The adapter's own entries win whole.** The adapter's `homeFiles` TOML is merged after the re-rooting. A table of
  the adapter's whose key names a path in the home replaces the copy's table of that key whole, so a re-rooted entry
  of the person's (`enabled = false`, say) cannot turn agentloft's status hook off. Every other table merges per
  field, the adapter's value winning on a leaf.
- **A home is named by its real path.** Codex keys trust by the real path of its home, so core makes the home's
  folder, resolves it, and gives that path to the adapter (`input.home`) and to the agent's environment (on macOS
  `/tmp` is a link, and a data folder under it gave a path Codex never matched).

## Alternatives
- **The person's hooks untrusted** (ADR 0037 as written; not chosen): the review picker swallows the first send and
  the person's hooks stop running.
- **`--dangerously-bypass-hook-trust`** (not chosen): it trusts every hook, also those the person never trusted, and
  core refuses the flag.
- **Re-key only `hooks.state`** (not chosen): core would parse Codex's own tables by name. Re-rooting every key under
  the copied folder needs no knowledge of Codex beyond "a key may name a path".

## Consequences
A Codex tab runs the hooks the person trusted at home and asks about the rest as their own Codex does. A table key that
names a path under the person's Codex folder for another reason is re-rooted too; a key under another folder, or under a
sibling folder sharing the prefix (`~/.codexbox`), is not. Tests: `a_copied_toml_keeps_the_person_s_hook_trust` and
`a_home_is_named_by_its_real_path` (`daemon/src/agents/home_tests.rs`), `the_home_is_told_by_its_real_path`
(`daemon/src/agents/start_tests.rs`), and the bundled Codex run through a linked folder in
`daemon/tests/bundled_agents.rs`; `scripts/check-agent-clis` checks it against the real Codex.
