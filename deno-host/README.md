# deno-host

What Deno runs for a plugin host (ADR 0024): `src/main.ts` with the plugin's main as its argument. The daemon embeds
this folder (without `test/`, `deno.json`, `package.json` and this file) in the runtime folder it gives each host.

- `src/link.ts`: the frames on stdin and stdout, the same as `daemon/src/plugins/link.rs`.
- `src/rpc.ts`: calls both ways, handlers, signals, streams. `src/context.ts`: the cause a handler's calls carry.
- `src/lifecycle.ts`: activate, deactivate, check, setup, holds, the plugin's log. `src/ctx/`: the plugin API.

Checks, with the pinned Deno (`scripts/fetch-deno`), from this folder:

    deno check --no-config src/main.ts
    deno fmt --check && deno lint
    deno test --no-config --no-remote --no-npm --allow-read=. test/

Do not use `deno task` here: with `package.json` present it rewrites the root `package.json` from `pnpm-workspace.yaml`.
`package.json` is only there so Node reads these files as ES modules.
