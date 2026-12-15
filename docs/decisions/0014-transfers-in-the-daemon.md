# 0014. Transfers are daemon routes

Status: accepted (2026-12-15, open questions round)

## Context
A browser client needs files from the daemon's machine (download) and a way to give it files (upload, drops and
pastes onto a terminal). v1 built both as core routes with tokens and a careful writer.

## Decision
The daemon owns `/d/<token>` and `/u/<token>`, the tokens, the temp-then-link writer, the name checks and the paste
into a terminal. Plugins ask through `ctx.transfers.offer(path)`. A drop on a terminal is the shell's. Tauri on the
daemon's own machine gets no download ("Reveal in Finder"); Tauri on a remote daemon downloads through v1's save gate
for remote windows.

## Alternatives
- A plugin feature over the proxy (not chosen); v1's behaviour is the model for the routes themselves.

## Consequences
The token, writer and gate rules of v1-invariants section 6 are carried by core and detailed in the Step 3.1 and 3.6
designs. Foundations §6 and §5.
