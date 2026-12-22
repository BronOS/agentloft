---
worth: soon
where: daemon/src/plugins/procs/env.rs (`which`, `absolute`), daemon/src/agents/checks.rs (`resolve`)
added: 2026-12-22
---
# An agent installed through a version manager's shim would start the manager instead

Core starts an agent's program by its real path: `which` and `absolute` follow links, and `checks::check` puts the
result in `argv[0]`. Some version managers put links to their own binary on the PATH and read the name they were
called by: mise's `~/.local/share/mise/shims/claude` is a link to `/usr/bin/mise`, and Volta's shims work the same
way. For such an install core would start `/usr/bin/mise --session-id …`, not Claude Code.

Found by reading the code on 2026-12-22 (the Linux run of Step 3.4), not tried with a real install. It touches no one
whose `claude` or `codex` is a real program, a script, or a link to its own binary.

A fix keeps the checks on the real path (executable, not inside a fenced folder) but starts the program by the path
it was found at. Starting by a link allows it to be swapped between the check and the start; decide whether that
matters, since the person's own PATH already chooses the program. Plugins' own programs go through the same two
functions, so check them too. ADR 0033 says "resolved to a real path" and would need a new ADR.
