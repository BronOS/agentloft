# 0026. The plugin sandbox, as measured: the package is all that runs, files go through the daemon

Status: accepted (2026-12-17, Step 3.3 design). Refines ADR
0003 (which flags a plugin gets, and that project files are not among them) and ADR 0004 (what project scope fences).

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
- **The package is all that runs.** No remote, `jsr:` or `npm:` import, no config file, no prompt: every
  host runs with `--no-remote --no-npm --no-config --cached-only --no-prompt` and a fixed import map that maps only the
  package and the host library to themselves. A package may hold no link pointing out of it; that is checked at
  install and at every start of a linked plugin.
- **Flags come from the stored approval, never from the manifest on disk.** One pure function builds them. A host
  gets read access to its package, the host library and its own data folder, write access to its own data folder,
  an environment of its own (a private home inside its data folder, nothing of the person's), a heap cap of 256
  MiB, and never `--allow-run`, `--allow-ffi`, `--allow-sys`, `--allow-env`,
  `--allow-import`, `--allow-scripts`, `--allow-all` or an inspector. Deno's cache and the import map live outside
  every folder the plugin may write, read-only to it: what fences a plugin must not be writable by it.
- **Files go through the daemon.** A plugin gets no Deno grant for a project's folder or for a folder from its
  settings. `ctx.files` asks the daemon, which opens beneath the granted folder: a link that stays inside the grant is
  followed, a link that leaves it is refused. There is no check-then-open: on Linux the kernel resolves beneath the
  folder (`openat2` with `RESOLVE_BENEATH | RESOLVE_NO_MAGICLINKS`), on macOS the daemon walks one component at a time
  on held descriptors. Writes under `.git/`, `.claude/`, `.codex/`, `.envrc`, `.vscode/`, `.idea/`, `.mcp.json`,
  `.husky/` and `.githooks/` are refused (each makes something run as the person), judged on the resolved path at any
  depth, names compared case-folded and normalized on every system. A manifest may declare an exception on a `files`
  entry, for that exact path from the root, and the approval says so first. The fence is one function, property-
  tested, shared with the one read outside the grants and with a child's working folder. Beneath any grant the fence
  also refuses the daemon's data folder, known by its identity whatever it is called, and the system's own trees
  (`/proc`, `/sys`, `/dev`, `/run` except `/run/media`, where Linux mounts removable drives): a project or a folder
  setting that holds one of them is refused at use. The fence does not try to judge what a plugin writes: a write
  grant to a folder is trust to put code there, since a plugin that may write a project can already edit its build
  scripts.
- **Net.** The approved hosts become the allow list, and an entry is a host name: an address literal is refused in a
  manifest's `net` and `oauth` entries, since the allow list goes by name. Always with a deny list: loopback, the
  private, link-local and carrier-grade IPv4 ranges, `0.0.0.0/8`, their IPv4-mapped IPv6 forms, `localhost`, `[::1]`
  and the daemon's own port. "Any public host" is never an open allow list: it is `ctx.net.fetchPublic`, a GET the
  daemon makes to public addresses only, with the address pinned, redirects checked again, and caps on size and time.
  Local ports are not offered in API 1.0.
- **Programs** stay ADR 0003's: the daemon starts them, argv only, from the approved `run` list. A name resolves on
  the person's login-shell PATH as read once at start, absolute entries only, never inside the project or a folder the
  plugin may write. The environment is an allow list. A program a plugin runs is outside every fence, and the approval
  says so first. Each child runs under a reaper shim (the daemon's own binary in a hidden mode) that ends the child's
  whole tree on stop and when the daemon dies (Linux; on macOS, which has no subreaper, the group and every process
  the shim has seen below itself, which misses one made and orphaned between two looks). The daemon is not a subreaper for everything: that would make every
  terminal's orphans its own.
- **Lifecycle.** A host starts lazily (a view connecting, an action, a command, a service call, a kept timer; never an
  emitted event) and stops after 60 s without a hold (a connected view, a live child, a pending call, an explicit hold
  with a reason). A plugin is turned on per project, and one that is on in no project does not run. Stopping is
  a `stop` call with 5 s, then the group is ended. A crash restarts it after 1 s, 5 s and 30 s while holds exist; the
  fourth crash within five minutes is `failed`; a host that does not say it is ready within 10 s of its start has
  crashed. Crashes count per backend whatever the holds, so starts that came from need reach `failed` too (a notice,
  commands refused until Restart); the backoff paces only the restarts nobody asked for, and a start by need right
  after a crash starts at once.
- **Scope (refining ADR 0004).** The project fence is now the daemon's, per call. Project scope still means one
  process, one data folder and one child cap per project. An app-scoped plugin may declare `files: $project` and
  names the project in each call.

## Alternatives
- **Deno's own path grants for the project** (ADR 0003's plan; not chosen): the spike showed links are followed out.
- **Refusing a project whose tree links out of it** (not chosen): surprising, and a link can appear after the check.
- **Refusing every link inside a project** (not chosen): `CLAUDE.md -> AGENTS.md` and a package manager's
  `node_modules` are links that stay inside.
- **An egress proxy in the daemon for every plugin connection** (not chosen): the IPv4 deny list holds after DNS, so
  only the "any host" case needs the daemon.
- **The system's Deno** (not chosen): the measurements above belong to one version.

## Consequences
A plugin's file access costs a call to the daemon, and the daemon does file and fetch work for plugins, off its async
workers and capped per host; the bench measures echo latency while a plugin reads and writes. Deno keeps direct file
access only to the plugin's own data folder. Known gaps, each with a backlog item or a check in Build: IPv6 local
ranges cannot be denied in Deno; macOS behaviour and a redirect from an allowed host to a denied one were not measured
when this was decided. Foundations §5.
