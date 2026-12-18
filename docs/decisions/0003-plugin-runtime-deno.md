# 0003. Plugin runtime: Deno, sandboxed

Status: accepted (2026-12-15, brainstorm). Refined by ADR 0026: Deno is bundled and pinned, and a plugin gets no
Deno grant for project folders (Deno's path grants follow a link out); files go through the daemon.

## Context
A Rust daemon and a Tauri desktop ship no JavaScript runtime, so one is bundled for plugin backends either way.
cc-cockpit's plugins had full Node access, stated honestly as the trust boundary.

## Decision
Plugin backends run in Deno. Manifest-declared network hosts and file paths, approved by the person at install,
become `--allow-net`, `--allow-read` and `--allow-write`. Deno never gets `--allow-run`: processes are spawned by the
daemon (see foundations §5).

## Alternatives
- Node with full trust (least friction, all of npm, no OS sandbox).
- WebAssembly components in the daemon (strongest sandbox; most npm libraries do not run, JS-in-WASM immature).
- Bun (no permission model).

## Consequences
A real sandbox: a plugin that reads mail cannot read `~/.ssh`. Accepted: an allowed binary runs unsandboxed; npm
packages with native addons do not run; ~30-50 MB per Deno process.
