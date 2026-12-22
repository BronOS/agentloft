# 0005. Agent adapters are plugins

Status: accepted (2026-12-15, brainstorm). Refined by ADR 0033: no `setup` call (core builds the skill folders and
every adapter home), the shapes of the adapter API, and the draft bit of ADR 0036 in place of `typed`.

## Context
The core is terminal-first: it must not name a specific agent. An adapter starts and resumes an agent, wires its
hooks, maps hook events to a status, finds the session id, and sets up skills and config.

## Decision
Adapters are app-scoped Deno plugins providing an agent (`launch`, `resume`, `onHook`, `setup`). Claude Code's adapter
is bundled; Codex's is built in the same work to prove the contract. Core keeps the send gate, paste delivery and the
`typed` rule, and trusts an adapter's status only for terminals that adapter launched. An adapter stays up while its
agents run.

## Alternatives
- Declarative adapter files interpreted by the daemon (breaks once an agent needs logic).
- Adapters built into the daemon in Rust (agents are core again; each new one needs a daemon release).

## Consequences
New agents need no daemon release. The hook path passes through the adapter's process within a budget (about 2 s for
a blocking Stop); an adapter that is down means status `unknown` and nothing is sent.
