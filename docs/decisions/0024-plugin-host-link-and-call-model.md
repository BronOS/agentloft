# 0024. A plugin host talks over its own pipes, as a principal of the one router

Status: accepted (2026-12-17, Step 3.3 design). Refines ADR 0011: a plugin host has no token, its children do;
"guest-originated" is carried as a cause, and a cause is cooperative. Amended by ADR 0034: an agent started from a
guest's work carries that guest's cause for the terminal's life.

## Context
Foundations said a plugin backend is a Deno child of the daemon that "asks", and that every transport sits under one
permission table (ADR 0012). It did not say how the host connects or how the daemon reaches a plugin.

Three facts shaped the answer. On the daemon's local socket a `hello` without a token is the local shell, the trusted
owner, so a plugin must never reach that socket. A loopback WebSocket needs a port and a token in the host's
environment, and plugins are denied loopback altogether (ADR 0026). And the spike on Deno 2.9.9 measured that a unix
socket needs read, write and a net grant on its path, while frames over stdin and stdout need no grant at all.

ADR 0011 said the daemon refuses `processes.spawn` for a guest-originated call. Nothing told the daemon which calls
those are: a plugin's own poll and its answer to a guest's click look the same.

## Decision
- **The link is the host's own stdin and stdout.** The daemon starts Deno with pipes and speaks length-prefixed
  frames over them, JSON or bytes. There is no token, port or socket: the daemon knows who is at the end of a pipe it
  made. stderr is the plugin's log.
- **A plugin host is a principal.** `Plugin { id, project? }`: a project-scoped host's project comes from its
  identity, never a payload; an app-scoped host names the project per call, and the grant rule checks that the plugin
  is on there. Its grant is read live on every call, from the stored approval, so a plugin disabled since its last
  call is refused on the next.
- **Every `ctx` call is a protocol method through the one router**, with a capability and a target like any other.
  There is no second door. A plugin never reaches access, installs, core settings, another plugin's data or the stop of
  the daemon, and that holds twice. The router lets a plugin's host call only `host.*` methods and
  `system.ping`, before any grant is read; and the grant rule has no arm for a plugin on any core capability (a
  host's terminal methods have capabilities of their own).
- **The daemon calls a host with `plugin.call { call, kind, from, deadline, payload }`**, a directed event answered
  by `host.reply`. The kinds: a view's connect, message, disconnect, shown and hidden, an action, a command, a service
  call and event, a timer, a setup step, the check, the send text, stop and abort. Build's interface task added one:
  `signal`, which carries what a `watch` or a handle's outcome delivers. A view's disconnect, shown and hidden, an
  abort and a signal are not answered; the others are. The daemon holds every deadline; the first caller is always
  answered.
- **`From` is the daemon's.** Every handler gets who asked: an owner, a guest (read or write), an agent, the local
  shell or a plugin, with the client and the project. It is never read from a payload.
- **Causes.** The host library runs each handler in an async context holding its `From`, and every `ctx` call made
  from it names that call. The daemon then applies the narrower rights of the cause. Only a guest's cause narrows in
  API 1.0: no spawn, no send to an agent, no link, no clipboard, and no file write, remove or rename, no sign-in, no
  terminal opened or revealed, no transfer, so a read guest never causes a write. A service call carries its cause:
  when a guest's act started the chain, the provider's `From` keeps the guest's cause while the caller it names is
  still the consuming plugin, so the limits hold down the chain. A cause must name a call still pending to that host;
  no cause means the plugin's own work. A cause lasts while its handler runs. Work a handler leaves behind (a timer, a
  promise, a listener) acts as the plugin itself when an owner, an agent or a plugin caused the call; after a call a
  guest caused has been answered, such work has its `ctx` calls rejected in the host library, so a guest's act never
  reaches the plugin's own grants through a timer. Releasing what the plugin holds (closing its terminal or view,
  ending its program) still carries the cause while the call runs. Once a call is aborted, its handler's further `ctx`
  calls are rejected as `cancelled`. **This is cooperative:** it keeps a correct plugin from acting for a guest beyond
  the guest's rights. A hostile plugin can drop the tag, and then it acts as itself, which is never wider than its
  approved grants. The boundary for what a plugin may start is the approval of its `run` list (ADR 0003).
- **Children.** A process the daemon starts for a plugin gets a child token (ADR 0011), and `aloft` inside it acts for
  that plugin. The daemon tells it apart from the host: a child's identity names the plugin and the child, and the
  router lets it call only `command.*` and `system.ping`. No `ctx` method is reachable off the host's own pipes.
- **Bytes.** One pipe carries file content, fetched bodies, blob bytes and process streams beside the calls: chunks
  of at most 256 KiB, with credit per stream, interleaved with JSON frames, at most 32 open streams a host each way.
  Bytes above 1 MiB between a host and the daemon travel as such a stream (64 MiB a file); blobs are for pages and
  services. Any frame counts as a sign of life, so a long read is never
  taken for a hang (10 s pings, 25 s of silence is a crash).
- **A call that waits does not block its connection.** A host has at most 64 calls in flight. Tracing the code for
  Build found that every handler answered inline in its connection's loop, so the interface task gives the router an
  answer that comes later.

## Alternatives
- **The local socket with a token** (not chosen): Deno would need three grants on the socket's path, the token would
  sit in the plugin's environment, and one mistake in the flags would leave a plugin on a socket where no token means
  the owner.
- **A loopback WebSocket** (not chosen): a port and a token to protect, on an address plugins are otherwise denied.
- **A plugin RPC of its own beside the router** (not chosen): a second place where rights are checked.
- **Causes enforced, not cooperative** (not possible): the plugin's process is one program; the daemon cannot see
  which of its handlers made a call.

## Consequences
The permission table, its property test and the audit log cover plugins with no new mechanism. The wire between host
and daemon is not part of the public API (ADR 0025): both ends ship with the daemon. A plugin's process can be
restarted without touching its views, which belong to the daemon. Foundations §2, §5, §6.
