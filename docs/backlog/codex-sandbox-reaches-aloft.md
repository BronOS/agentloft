# A Codex agent's aloft from inside Codex's sandbox

In Codex's default sandbox (workspace-write) a command Codex runs cannot connect to agentloft's local socket: Seatbelt
denies a unix-socket connect unless network is on. Today a Codex agent's `aloft` works only when the person approves
running it outside the sandbox (a known limit in `docs/plugins/guide.md`, decision D46 of run 014).

`aloft room` is allowed by a rule in the adapter's home (ADR 0045). This item is for the rest: `aloft agent`,
`aloft browser` and plugins' commands.

Later option: a narrow allowance for the daemon's socket folder only, through a Codex permissions profile
(`default_permissions`, `[permissions.<name>.network] unix_sockets = {"<dir>" = "allow"}`). Codex 0.179.0 applies it
only through its managed network proxy (macOS only), which reroutes all other traffic, and refuses
`default_permissions` next to a `sandbox_mode` the person's copied config may set. Worth it only if people hit the
approval often; check what a newer Codex offers first.

Found: 2026-12-20, by Oleg's `scripts/check-agent-clis` run (codex_sandbox_reaches_socket).
