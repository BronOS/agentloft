# 0026. The plugin sandbox, as measured: the package is all that runs, files go through the daemon

Status: accepted (2026-12-17, Step 3.3 design; decisions D12, D15, D16, D19). Refines ADR 0003 (which flags a plugin
gets, and that project files are not among them) and ADR 0004 (what project scope fences).

## Context
ADR 0003 chose Deno and said a plugin's approved hosts and paths become `--allow-net`, `--allow-read` and
`--allow-write`. ADR 0004 gave project scope its reason: the process is fenced to its project's folder.

A spike ran Deno 2.9.9 on Linux against those assumptions (`docs/spikes/step-3.3-deno.md`). It found:
- Path grants are lexical. A link inside a granted folder is followed out of it, for reads and for writes; a deny
  entry is defeated by a link that aliases it. A cloned repository with `x -> ~/.ssh/id_ed25519` would be readable.
- Static imports and literal dynamic imports skip the read check, and remote imports are fetched by default.
- A net allow list goes by name, not address: an allowed name that resolves to loopback reaches loopback. A deny
  entry given as an IPv4 range is checked again after DNS; the IPv6 local ranges cannot be denied.
- Environment, subprocesses, FFI, system information, `/proc` and the daemon's socket stay closed with no flag, and a
  process with path-scoped grants cannot create links.
- A host starts in about 20 ms and idles at about 36 MB.
macOS was not measured.

## Decision
- **Deno is bundled and pinned.** One file beside the daemon's binary, named by version and sha256 in
  `runtime/deno.toml` and checked before the first start. Never a `deno` from PATH; a mismatch means plugins are
  unavailable, with a notice. It changes only with an agentloft release.
- **The package is all that runs (D12, D19).** No remote, `jsr:` or `npm:` import, no config file, no prompt: every
  host runs with `--no-remote --no-npm --no-config --cached-only --no-prompt` and a fixed import map that maps only the
  package and the host library to themselves. A package may hold no link pointing out of it; that is checked at
  install and at every start of a linked plugin.
- **Flags come from the stored approval, never from the manifest on disk.** One pure function builds them. A host
  gets read access to its package, the host library and its own data folder, write access to its own data folder,
  an environment of its own (a private home and cache inside its data folder, nothing of the person's), a heap cap,
  and never `--allow-run`, `--allow-ffi`, `--allow-sys`, `--allow-env`,
  `--allow-import`, `--allow-scripts`, `--allow-all` or an inspector.
- **Files go through the daemon (D15).** A plugin gets no Deno grant for a project's folder or for a folder from its
  settings. `ctx.files` asks the daemon, which opens beneath the granted folder without following links and refuses
  everything else: a link out is refused, not followed. Writes under `.git/`, `.claude/`, `.codex/`, `.envrc`,
  `.vscode/` and `.idea/` are refused unless the manifest declares them (each runs code as the person), judged on the
  resolved path at any depth. The fence is one function, property-tested, shared with the one read outside the grants
  and with a child's working folder.
- **Net (D16).** The approved hosts become the allow list, always with a deny list: loopback, the private,
  link-local and carrier-grade IPv4 ranges, `0.0.0.0/8`, their IPv4-mapped IPv6 forms, `localhost`, `[::1]` and the
  daemon's own port. "Any public host" is never an
  open allow list: it is `ctx.net.fetchPublic`, a GET the daemon makes to public addresses only, with the address
  pinned, redirects checked again, and caps on size and time. Local ports are not offered in API 1.0.
- **Programs** stay ADR 0003's: the daemon starts them, argv only, from the approved `run` list. A name resolves on
  the person's login-shell PATH as read once at start, absolute entries only, never inside the project or a folder the
  plugin may write. The environment is an allow list. A program a plugin runs is outside every fence, and the approval
  says so first.
- **Lifecycle.** A host starts lazily (a view connecting, an action, a command, a service call, a kept timer; never an
  emitted event) and stops after 60 s without a hold (a connected view, a live child, a pending call, an explicit hold
  with a reason). Stopping is a `stop` call with 5 s, then the group is ended. A crash restarts it after 1 s, 5 s and
  30 s while holds exist; three in five minutes is `failed`.
- **Scope (refining ADR 0004).** The project fence is now the daemon's, per call. Project scope still means one
  process, one data folder and one child cap per project. An app-scoped plugin may declare `files: $project` and
  names the project in each call.

## Alternatives
- **Deno's own path grants for the project** (ADR 0003's plan; not chosen): the spike showed links are followed out.
- **Refusing a project whose tree links out of it** (not chosen): surprising, and a link can appear after the check.
- **An egress proxy in the daemon for every plugin connection** (not chosen): the IPv4 deny list holds after DNS, so
  only the "any host" case needs the daemon.
- **The system's Deno** (not chosen): the measurements above belong to one version.

## Consequences
A plugin's file access costs a call to the daemon, and the daemon does file and fetch work for plugins, off its async
workers and capped per host; the bench measures echo latency while a plugin reads and writes. Deno keeps direct file
access only to the plugin's own data folder. Known gaps, each with a backlog item or a check in Build: IPv6 local
ranges cannot be denied in Deno; macOS behaviour and a redirect from an allowed host to a denied one were not measured
when this was decided. Foundations §5.
