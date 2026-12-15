# 0001. Plugin API: a pure clean break from cc-cockpit

Status: accepted (2026-12-15, brainstorm)

## Context
cc-cockpit's plugin API (~1,800 lines of types) is used by 7 bundled plugins and ~17 of the owner's own. Its host
half (storage, secrets, settings, OAuth, exec, services, commands) is stable; its UI and agent half (panels, slots,
overlays, parts, page tabs, tab toggles, terminal buttons, `ctx.sessions`) is what agentloft redesigns.

## Decision
The agentloft plugin API is designed from scratch, with no pull toward v1. Plugins are rewritten, not ported.

## Alternatives
- A clean break that keeps the stable host parts nearly identical (mechanical ports).
- A compatibility shim emulating v1's `ctx` and `ccPanel` on top of agentloft.

## Consequences
Every plugin needs a rewrite before it runs on agentloft; no plugin runs on day one. The API reflects agentloft's
concepts only, with nothing carried over from v1's eight UI surfaces.
