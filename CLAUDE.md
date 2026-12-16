# agentloft

Read `docs/design/foundations.md` first (source of truth). Decisions: `docs/decisions/` (ADRs; a changed decision is
a new ADR, the design doc is edited in place, never "§N overrides"). v1 lessons: `docs/v1-invariants.md` (every
cc-cockpit rule mapped to keep, plugin, structural or drop, each with its ADR).

State: Step 1 (protocol skeleton) is built and passed. Step 2 (walking skeleton) added terminals (a real pty, the grid,
snapshots, query answers), viewers with a size owner and guests, terminal frames and events in the TS client, and the
bench, and a minimal Tauri desktop spike in `desktop/`; it passed (reports in `docs/spikes/step-2.md`, open items in
`docs/backlog/`), and Step 3 goes ahead as designed. Nothing else exists yet: no store, plugins, web client or real
desktop app. The UX for Step 3 is designed: `docs/ux/` (start at its README; clickable mock-ups, the design system,
the v1 findings), and every Step 3 screen follows it.

## Layout

- `protocol/`: the Rust protocol types, the one source of truth (ADR 0007). A method is a `Method` impl plus a line in
  `registry!` (`protocol/src/methods/mod.rs`).
- `daemon/`: the daemon. `access.rs` is the one grant rule, `router.rs` the one enforcement point, `http.rs` the TCP
  front door (loopback only: the client's files, `/auth/redeem`, `/ws`), `server.rs` the WebSocket connections, from
  there or from `aloft`'s local socket. The store under the data folder (`AGENTLOFT_DATA_DIR` in tests) keeps only
  credential hashes; this Mac's credential is the `local-token` file there.
- `sdk/`: the TS client over the generated `sdk/src/protocol.gen.ts`, and in `sdk/src/xterm/` the terminal pieces the
  web client and `desktop/` share.
- `client/`: the web client (React, Vite), built to `client/dist`, which the daemon embeds; see its README.
- `bench/`: starts the release daemon and measures idle memory, echo latency and ping latency under a flood, against
  budgets.

## Commands

- `cargo test`, `cargo clippy --all-targets -- -D warnings`, `cargo fmt --all` (width 120, `rustfmt.toml`).
- `cargo run -p agentloft-protocol --bin gen`: regenerate `sdk/src/protocol.gen.ts` and `protocol/capabilities.md`
  after any protocol change, and commit both (tests compare the bytes).
- `pnpm install` once at the root (a pnpm workspace: `client/`, `sdk/`), then `pnpm -C sdk typecheck` (includes
  `test/types.check.ts`, compile-time checks of the typed client) and `pnpm -C sdk test` (builds the daemon and runs it
  end to end; the daemon is started with `--exit-with-stdin`, so it never outlives the runner).
- `pnpm -C client typecheck`, `pnpm -C client lint`, `pnpm -C client test` (builds, then Vitest), `pnpm -C client e2e`
  (builds the client, then the daemon embedding it, then Playwright). Build the client before a release daemon.
- `cargo build --release -p agentloft-daemon -p agentloft-bench && target/release/agentloft-bench`: the bench. One
  line per measure; exit 1 is a failed gate, 2 a bench that could not run. The defaults are CI's budgets (memory < 50
  MB, echo p99 < 50 ms, flood ping reported); on a person's machine add `--echo-p99-ms 10 --flood-ping-p99-ms 50`.
  `--only rss,echo,flood` picks measures; `--daemon <path>` runs another build.

## Rules that are code

- A method without a capability does not compile (`Method` has no defaults; the doctest in `protocol/src/lib.rs`).
- A protocol method without a daemon handler stops the daemon at start (`Router::missing`).
- `allows` matches exhaustively over capabilities and principals: a new variant needs a decision for each.
- No 64-bit integers on the wire (`no_64_bit_integers_on_the_wire`).
