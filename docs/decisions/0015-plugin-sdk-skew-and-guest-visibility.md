# 0015. Plugin SDK skew and guest visibility by static closure

Status: accepted (2026-12-15, open questions round). Refined by ADR 0029 (which SDK release a page is served) and
ADR 0031 (a plugin must also be guest-aware; guests see views only as main-area tabs; every provider on in the
project counts, not only the picked one).

## Context
v2 serves versioned, immutable SDK bundles, so a plugin needing a newer one on an older daemon is the remaining
skew case. v1 tracked an overlay's provenance (`via`) at run time so a guest was never shown a hidden plugin's data.

## Decision
- **SDK skew (G1):** the manifest's `sdk` range is checked at install, update and enable and refused with "needs
  agentloft >= X". The marketplace hides entries the daemon cannot run. A page never loads half-broken.
- **Provenance (G2):** a static closure. A guest sees a plugin's views only when every plugin linked to it through
  services, in either direction (manifests and the project's provider picks), is visible to that guest. No run-time
  `via`; coarser than v1, fails closed.

## Alternatives
- v1's behaviour: a growing run-time `via` per overlay.

## Consequences
A plugin linked to a hidden plugin is hidden from a guest even if it never shows that data. Foundations §5 and §2.
