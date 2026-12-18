---
worth: yes
where: .github/workflows/ci.yml, docs/spikes/step-3.3-deno.md
added: 2026-12-17
---
# the plugin runtime's macOS paths are not run where it is built

Step 3.3 is built on Linux. Three parts behave differently on macOS, and the build machine can at most compile them
(`cargo check` for the macOS target), not run them:

- the file fence: on macOS it is the daemon's own walk, one component at a time on held descriptors, where Linux asks
  the kernel to resolve beneath the folder (ADR 0026);
- Deno itself: the spike measured 2.9.9 on Linux only (path grants, the net deny list after DNS, a redirect from an
  allowed host to a denied one, the import map);
- a plugin's children: the reaper ends a whole tree on Linux; on macOS it reaches the group and its session, the
  limit terminals have.

No branch is pushed for a CI run on `macos-latest` (the owner's decision, 2026-12-18): he runs these checks on his
Mac. Before Step 3.3 goes into main: run the suites on the Mac (CLAUDE.md, Commands) and add what was measured to
the spike report. A difference found there is a refusal in the flags function or the fence, or its own item here.
