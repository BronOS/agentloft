# agentloft

Read `docs/design/foundations.md` first (source of truth). Decisions: `docs/decisions/` (ADRs; a changed decision is
a new ADR, the design doc is edited in place, never "§N overrides"). v1 lessons: `docs/v1-invariants.md` (every
cc-cockpit rule mapped to keep, plugin, structural or drop, each with its ADR).

State: Step 1 (protocol skeleton) is built and passed. Nothing past it exists yet: no terminals, store, plugins or clients.

## Layout

- `protocol/`: the Rust protocol types, the one source of truth (ADR 0007). A method is a `Method` impl plus a line in
  `registry!` (`protocol/src/methods.rs`).
- `daemon/`: the daemon. `access.rs` is the one grant rule, `router.rs` the one enforcement point, `server.rs` the
  WebSocket listener (skeleton: loopback only, tokens from `--principals`).
- `sdk/`: the TS client over the generated `sdk/src/protocol.gen.ts` (npm until the pnpm workspace arrives with the
  web client).

## Commands

- `cargo test`, `cargo clippy --all-targets -- -D warnings`, `cargo fmt --all` (width 120, `rustfmt.toml`).
- `cargo run -p agentloft-protocol --bin gen`: regenerate `sdk/src/protocol.gen.ts` and `protocol/capabilities.md`
  after any protocol change, and commit both (tests compare the bytes).
- In `sdk/`: `npm run typecheck` (includes `test/types.check.ts`, compile-time checks of the typed client) and
  `npm test` (builds the daemon and runs it end to end; the daemon is started with `--exit-with-stdin`, so it never
  outlives the runner).

## Rules that are code

- A method without a capability does not compile (`Method` has no defaults; the doctest in `protocol/src/lib.rs`).
- A protocol method without a daemon handler stops the daemon at start (`Router::missing`).
- `allows` matches exhaustively over capabilities and principals: a new variant needs a decision for each.
- No 64-bit integers on the wire (`no_64_bit_integers_on_the_wire`).
