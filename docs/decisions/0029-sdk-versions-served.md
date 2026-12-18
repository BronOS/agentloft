# 0029. A plugin's page gets the newest SDK of the major it declares

Status: accepted (2026-12-17, Step 3.3 design; decisions D17, D36, D37). Changes foundations §3 "a plugin pins the SDK
version it was built for"; refines ADR 0015 (the `sdk` range check stays).

## Context
Foundations said the daemon serves versioned, immutable SDK bundles and a plugin pins the one it was built for. v1
had the opposite problem: a kit served by the app changed under every plugin, so plugins vendored it.

Pinning has a cost of its own: the daemon carries every bundle ever released, and a fix to the page module of 1.2
never reaches a plugin built for 1.2. With the API frozen per major and minors additive by a test (ADR 0025), a
plugin built for 1.2 runs on 1.5.

## Decision
- A release is a folder, `sdk/releases/<version>/` (`view.js`, `al.css`, and an `index.json` with a sha256 for each
  file), embedded in the daemon and served at `/sdk/<M.m.p>/…`, immutable (ADR 0028). A test fails when a released
  file changes or a version disappears. Each file is one self-contained bundle: nothing imports across versions.
- **A plugin's page is served the newest release of the major its `sdk` range names** (`sdk: ^1.2` on a daemon with
  1.5 gets 1.5). A page imports `/sdk/<major>/…` (`/sdk/1/view.js`), which serves the newest kept release of that
  major and is revalidated on each load (`no-cache`, an ETag from the file's sha256) (D36). The backend's host
  library is the daemon's own, always.
- **A bad minor is pulled back** by serving the one before it: the folders stay, and the major's path then answers
  with the older one. A plugin whose lower bound is the bad minor cannot be served an older one, so the `sdk` check
  at enable and start stops it with a notice until a patch ships.
- Until 1.0.0 is cut, the release in the tree is `1.0.0-dev`, counted as 1.0.0 and deleted at the cut (D37).
- The daemon serves the current and the previous major for at least 12 months.
- ADR 0015's check is unchanged: a range the daemon cannot satisfy is refused at install, update and enable with
  "needs agentloft >= X", and the index hides such entries.

## Alternatives
- **Pinned to the exact version** (foundations' rule; not chosen): every past bundle forever, and no fix reaches a
  shipped plugin.
- **Vendored by each plugin, as v1** (not chosen): the reason v2 serves the SDK at all (v1-invariants, the overlay
  kit row).

## Consequences
A bug in a new minor reaches every plugin of that major at once; the answer is pulling the minor back, which is one
release. A plugin author cannot hold a page on an old minor. The additive-only test on the API (ADR 0025) is what
makes this safe, so it guards behaviour as well as types only as far as its cases go. Foundations §3, §5.
