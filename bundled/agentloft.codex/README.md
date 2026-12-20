# agentloft.codex

The bundled Codex adapter, written only against the public plugin API (`agentloft:plugin`).

- `backend/codex.ts`: the pure part: the command lines (always `--no-daemon`; `codex resume <id>`; isolated
  `--sandbox read-only --ask-for-approval on-request`), the home's files (our `hooks.json`, and one
  `[hooks.state."<home>/hooks.json:<event>:0:0"] trusted_hash` table a hook, which core merges into the copied
  `config.toml`), what a hook means, the latest reply, and what `--help` says.
- `backend/adapter.ts`: the calls: `detect` runs `which codex`, `codex --version`, `codex --help` and
  `codex resume --help` (once a path and version; the result is kept in the app store under a key of both),
  `codex login status` and `codex debug models`; `launch` and `resume` refuse, by name, a flag or value that the
  help does not list; no env (the token never goes through Codex's config); `trusted` answers false.
- `test/`: `deno test` with an import map that does not ship. From this folder, with the pinned Deno:

      deno test --no-config --no-remote --no-npm --import-map=test/import-map.json test/
      deno check --no-config --no-remote --no-npm --import-map=test/import-map.json backend/main.ts
      deno fmt --line-width=120 --check backend test && deno lint backend test
