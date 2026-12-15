# 0007. Protocol: Rust types are the source of truth

Status: accepted (2026-12-15, brainstorm)

## Context
The daemon (Rust), clients (TS), Deno plugins (TS) and `aloft` all speak one protocol, written first and generated
for both sides.

## Decision
Messages are Rust `serde` types in the `protocol` crate; TS types are generated (`specta` or `ts-rs`), committed and
guarded by a bytes test. JSON over WebSocket; binary frames only for terminal bytes.

## Alternatives
- Protobuf (built-in evolution rules; clumsy unions, binary wire).
- JSON Schema or TypeSpec (neutral; weak Rust generation for tagged unions).

## Consequences
The side that enforces rules checks the protocol at compile time; the wire is readable. TS is always downstream;
versioning and compatibility are ours to manage.
