# agentloft.claude

The bundled Claude Code adapter, written only against the public plugin API (`agentloft:plugin`).

- `backend/claude.ts`: the pure part: the command lines (`--session-id`, `--resume`, our `--settings` hooks,
  `--plugin-dir` for core's skill folder, the isolated flags), what a hook means, the latest reply, and what
  `--help` says (the version gate's flags, the efforts).
- `backend/adapter.ts`: the calls: `detect` runs `which claude`, `claude --version`, `claude --help` (once a path
  and version; the result is kept in the app store under a key of both) and `claude auth status`; `launch` and
  `resume` refuse, by the flag's name, a flag that `--help` does not list; `onHook` answers the status and keeps
  Stop's `last_assistant_message` under one key a terminal (256 KiB); `trusted` answers false.
- `test/`: `deno test` with an import map that does not ship. From this folder, with the pinned Deno:

      deno test --no-config --no-remote --no-npm --import-map=test/import-map.json test/
      deno check --no-config --no-remote --no-npm --import-map=test/import-map.json backend/main.ts
      deno fmt --line-width=120 --check backend test && deno lint backend test
