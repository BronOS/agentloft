# 0012. One permission table for every transport; no sign-in-less mode

Status: accepted (2026-12-15, open questions round)

## Context
In v1, view message channels and HTTP routes each needed their own checks beside the method table. Its no-sign-in
mode made a guest that dropped its cookie the anonymous owner.

## Decision
- **Table scope (D1):** every transport goes through the one permission table: methods, events, a view's messages to
  its backend, and every HTTP route (proxy, SDK, plugin files, transfers), each declared in Rust and compile-checked.
  Nothing is hand-checked.
- **No sign-in-less mode (D2):** none. Tauri uses the token file; a local browser pairs through `aloft open` (a
  one-time link). There is no anonymous caller at all.

## Alternatives
- v1's behaviour: methods and events in one table, ports and routes checked by hand; a gateway mode with no sign-in.

## Consequences
A new route or channel without a declaration does not compile. The v1 rules that only existed because of the
no-sign-in mode (no guests while it is on, leaving it drops streams) are dropped. Foundations §1 and §2.
