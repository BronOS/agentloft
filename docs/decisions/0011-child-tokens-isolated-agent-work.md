# 0011. Child tokens and isolated agent work

Status: accepted (2026-12-15, open questions round). Refined by ADR 0024: a plugin's host has no token (it is known by
its pipes), its children do; "guest-originated" is a call's cause, which is cooperative. Amended by ADR 0035: an
untrusted folder no longer isolates the owner's agent, and guest-started work there is refused; by ADR 0034: an agent
started from a guest's work keeps that origin for the terminal's life.

## Context
A process the daemon spawns for a plugin (an Ask-style `claude -p`) has no terminal token, so `aloft` inside it would
read as the local shell and get access-changing commands. Guest-originated agent work runs as the owner's OS user.
Folder trust was Claude-specific in v1.

## Decision
- **Child token (B1):** the daemon puts a token in the env of every child it spawns. A plugin's child acts as that
  plugin (its grants, never more), an agent's child as that agent. Only a token-less process reads as the local
  shell. Not a boundary: same OS user, a process can drop its env.
- **Guest work (B2):** the daemon enforces it. A guest-originated call cannot use `processes.spawn`; it can only
  start an agent through the adapter's isolated mode (the adapter builds the argv and checks every flag in `--help`).
  The daemon refuses when the adapter has no isolated mode.
- **Folder trust (B3):** an adapter method `trusted(folder) -> bool` from the agent's own config (Claude's
  `hasTrustDialogAccepted`, Codex's `trust_level`), read-only, re-read at each start. Untrusted or unknown means
  isolated mode.

## Alternatives
- v1's behaviour: Ask's process resolved to a window caller by main's own special case, and the guest flags lived
  in core.

## Consequences
A prompt-injected plugin process cannot reconfigure access. Every adapter must offer an isolated mode and a trust
check, or guest-originated agents are refused for it. Foundations §2 and §4.
