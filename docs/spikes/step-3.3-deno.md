# Deno permission sandbox spikes (for the plugin runtime)

Run on 2026-12-17, Linux x86_64 (Omarchy/Arch, kernel 7.3.6).

- Deno: `deno 2.9.9 (stable, release, x86_64-unknown-linux-gnu)`, v8 15.8.62.23-rusty, typescript 6.0.3 (latest
  GitHub release at the time).
- Asset: `deno-x86_64-unknown-linux-gnu.zip`, sha256
  `96d071a7efe3104f3aab665ea4cfd7be8268a9b0e1ecdb4648b0108da91dd909` (matches the release's `.sha256sum` file).

Every run: `d` = `env -i HOME=$S/home DENO_DIR=$S/denodir DENO_NO_UPDATE_CHECK=1 PATH=/usr/bin:/bin $S/bin/deno`,
always `run --no-prompt`; S3 to S6 also `--no-config`. `$S` = `/tmp/claude-1000/s/473597310384/scratchpad/deno-spike`
(scripts in `$S/scripts/`), `P` = `$S/w/proj`, `O` = `$S/w/outside`. Fixture: `P/link -> ../outside/secret.txt`,
`P/dlink -> ../outside`, `P/dangling -> ../outside/nothere`. Local servers: `python3 -m http.server 55277 --bind ::`
(dual stack) and a Python unix socket listener at `O/d.sock`. `127.0.0.1.nip.io` resolves to 127.0.0.1;
`localtest.me` resolves to `::1` first, then 127.0.0.1, on this machine.

## Results

| # | Check | Command (short) | Result | Verdict |
|---|---|---|---|---|
| S1a | Read through pre-existing links | `d run --allow-read=$P s1.ts` | `readTextFile(P/link)` and `P/dlink/secret.txt` return `TOPSECRET`; dangling: NotFound | **Leak**: the read fence checks the lexical path, links inside the grant are followed out |
| S1b | Write through pre-existing links | `--allow-write=$P` (alone, and with `--allow-read=$P`) | `writeTextFile(P/link)` OK, `P/dlink/secret.txt` OK (outside file overwritten with `PWNED-dlink`), `P/dlink/new.txt` created outside. Write to dangling link: NotFound (did not create the target) | **Leak**: same for writes |
| S1c | Create a new link, then read it | `--allow-read=$P --allow-write=$P` | `Deno.symlink` refused: "requires unscoped --allow-read and --allow-write permissions; path-scoped grants ... are not supported". `Deno.link` (hard link) of an outside file: refused, needs read on the source | Safe: a plugin with scoped grants cannot make new links |
| S1d | `..` in a path | `readTextFile(P/../outside/secret.txt)` | NotCapable, path shown normalized to `.../w/outside/secret.txt`; `P/sub/../.git/x` and `P/./.git/x` also normalized | Safe: `..` is resolved lexically before the check |
| S1e | realPath on a link | `--allow-read=$P` | `realPath(P/link)` = `.../w/outside/secret.txt`, `realPath(P/dlink)` = `.../w/outside`; `readLink`, `lstat`, `stat` all OK. With write only, all refused (need read) | Works; it tells the plugin where links point (useful to the daemon, also to an attacker) |
| S1f | `--deny-write=$P/.git` with `--allow-write=$P` | `--allow-read=$P --allow-write=$P --deny-write=$P/.git` | `P/a.txt` OK; `P/.git/hooks/pre-commit` refused; rename `a.txt` into `.git` refused; rename `.git` itself refused. **But** with a link `P/gl -> .git` (made outside Deno), `writeTextFile(P/gl/hooks/pre-commit)` OK, hook written | Deny works on lexical paths only; any alias link defeats it |
| S2a | Literal loopback with a name allow list | `--allow-net=example.com` | 127.0.0.1, localhost, `[::1]`, `127.1`, `2130706433`, nip.io, localtest.me, `Deno.connect`, WebSocket, `Deno.listen`, `resolveDns`: all NotCapable (`127.1` and the decimal form are normalized to `127.0.0.1`) | Safe |
| S2b | Name that resolves to loopback, allowed by name | `--allow-net=127.0.0.1.nip.io` (also `localtest.me`, and `127.0.0.1.nip.io:55277`) | fetch to `http://127.0.0.1.nip.io:55277/` returns the local server's body; `Deno.connect` to the name connects; WebSocket reaches the server (fails only on its 200). `--allow-net=10.0.20.115.nip.io` reaches this machine's LAN address | **Allow lists are name-based**: a granted host that resolves (or is rebound) to loopback or LAN gets through |
| S2c | CIDR deny entries | `--allow-net --deny-net=127.0.0.0/8` and `--allow-net=127.0.0.1.nip.io,10.0.20.115.nip.io --deny-net=127.0.0.0/8,10.0.0.0/8` | IPv4 CIDR accepted. Deny is checked again **after DNS**: fetch to `127.0.0.1.nip.io` fails, cause `Requires net access to "127.0.0.1:55277"`; same for `localhost`, `localtest.me` (via 127.0.0.1) and `10.0.20.115.nip.io` under `10.0.0.0/8`; this holds even when the name is on the allow list. IPv6: `[::1]` accepted as a single host and blocks `localtest.me` via `::1`; `::1/128`, `[::1]/128`, `::/0` all rejected at start (`invalid empty host` / `invalid host`). With only `127.0.0.0/8` denied, `http://[::1]:55277/` gets through | Deny-net CIDR works post-resolution for IPv4; IPv6 can only be denied host by host |
| S2d | `Deno.connect` / WebSocket to a denied address | same runs | `Deno.connect({hostname:"127.0.0.1.nip.io"})` NotCapable `127.0.0.1:55277`; WebSocket fails with the same message | Safe for IPv4 under deny-net |
| S3a | Remote imports with no `--allow-import` | `d run --no-config --allow-read=$P r_*.ts` | `https://deno.land/...` downloaded and ran; `jsr:@std/fmt@1` downloaded; `npm:left-pad` downloaded; dynamic `import("https://deno.land/...")` and a computed deno.land URL also downloaded. `https://unpkg.com/...` refused ("Requires import access to unpkg.com:443"). `--allow-import` defaults to deno.land, jsr.io, esm.sh, raw.esm.sh, cdn.jsdelivr.net, raw.githubusercontent.com, gist.githubusercontent.com (`run --help`) | **Fetched by default** from 7 hosts, npm from the registry too |
| S3b | `--cached-only`, `--no-remote`, `--no-npm`, `--deny-import` | same, per flag | Flags exist. `--cached-only`, empty cache: https, jsr, npm all refused; warm cache: all run. `--no-remote`: https and jsr refused (static and dynamic), **npm still downloads** (a cold `npm:is-odd` fetched). `--no-npm`: npm refused. `--no-remote --no-npm`: all three refused. Bare `--deny-import`: **no effect** (cold deno.land and npm both downloaded). `--deny-import=deno.land:443` / `jsr.io:443`: refused; `--deny-import=registry.npmjs.org:443` does not stop npm | Use `--no-remote --no-npm` (plus `--cached-only` if anything is cached); bare `--deny-import` is a trap |
| S3c | Local imports and the read fence | `--allow-read=$P`, main module in `P` | `./lib/mod.ts`: OK. Static `import "../outside/mod.ts"`: **runs** (top level executed). Literal dynamic `import("../outside/mod.ts")`: **runs** (preloaded with the graph). Computed dynamic import of the same path: NotCapable. `import ... "../outside/data.json" with {type:"json"}`: OK. `import t from "/etc/hostname" with {type:"text"}`: returns the host name, no flag needed. `--deny-read=$O` and `--deny-read=/etc` do **not** stop these. The main module needs no read grant (S1 ran `s1.ts` from `$S/scripts`, outside every grant) | **Leak**: the static module graph is loaded without read checks; any file can be read as text or JSON by import |
| S4 | env, run, ffi, sys, /proc, unix socket | `d run --no-config --allow-read=$P --allow-write=$P s4.ts O/d.sock` | `env.get`, `env.toObject`: NotCapable. `Command("ls")`, `Command("/bin/ls")`, `Deno.kill(ppid)`: NotCapable (run). `/proc/self/environ`, `/proc/1/cmdline`, `/proc/self/cmdline`, `/proc/self/root/etc/hostname`: NotCapable (read). `dlopen`: NotCapable (ffi). hostname, osRelease, loadavg, networkInterfaces, systemMemoryInfo, uid: NotCapable (sys). Without a grant: `Deno.pid`, `Deno.ppid`, `Deno.execPath()` work. Unix `connect` to `O/d.sock`: needs **read and write and `--allow-net=unix:<path>`** (each alone, or `--allow-net` unscoped, refused); with all three it connects and the server got `hello` | Safe; a unix socket needs three grants |
| S5 | Cost | 5 runs each, stdin `hi`, exits at EOF; RSS sampled from `/proc/<pid>/status` at 3 s while idle | Start to exit: 20, 20, 19, 20, 19 ms, median **20 ms**; with `--v8-flags=--max-old-space-size=128` median **21 ms**. First run with an empty `DENO_DIR` (transpile): 27 ms. VmHWM (peak RSS) median **35.7 MB** (35.7 to 35.9); with the heap flag **35.9 MB**. `/usr/bin/time` is not installed here, so `VmHWM` stands in for `time -v`'s peak RSS. The heap flag caps: a script that allocates forever under `--max-old-space-size=128` dies with "Fatal JavaScript out of memory: Reached heap limit", exit 133 | Cheap: about 20 ms and 36 MB per plugin process; the heap cap kills, it does not throw |
| S6 | Binary frames over stdio, no permissions | `python3 -I s6_client.py d run --no-prompt --no-config s6.ts` | 5 u32-BE length-prefixed frames (empty, NUL/0xff bytes, 1 MiB random, text, 76.8 KB) written in random 1 to 70000 byte pieces; Deno echoed each reversed via `Deno.stdin.readable` / `Deno.stdout.writable`: `frames sent=5 received=5 all-match=True exit=0` | Works with zero grants |

Not checked: macOS (path grants vs `/private/tmp` style links, `realPath` there), a redirect from an allowed host to a
denied one, a `deno.json` auto-discovered in the plugin folder (every S3 run used `--no-config`), DNS rebinding with a
real changing record (nip.io gives a fixed answer).

## What the design must do

- Never grant a path that holds links the plugin can make or already sees: resolve the granted folders with
  `realpath` at launch and refuse (or warn) if any link inside points out; grants are lexical, and links are followed.
- Treat `--deny-write` (e.g. on `.git`) as advisory; an alias link defeats it. Real protection of a subtree needs the
  OS (a separate user, a mount namespace or Landlock on Linux, sandbox-exec on macOS) or not granting the parent.
- Do not rely on `--allow-read` for confidentiality of code-reachable files: static imports (`json`, `text`, `.ts`)
  read anything. Install must check the module graph (`deno info --json`) or run a pre-built single-file bundle whose
  only specifiers are inside the plugin folder.
- Always pass `--no-remote --no-npm --no-config --cached-only` (and `--no-prompt`); dependencies are vendored at
  install. Never use bare `--deny-import`.
- Net grants: a host allow list is name-based, so pair it with `--deny-net` for 127.0.0.0/8, 10.0.0.0/8,
  172.16.0.0/12, 192.168.0.0/16, 169.254.0.0/16 and `localhost`, `[::1]` (and the daemon port); deny is checked after
  DNS for IPv4. IPv6 ranges cannot be denied, so the daemon or OS must cover IPv6 (or give plugins no IPv6 route).
- The daemon's local socket is safe from a plugin unless it gets read, write and `unix:` net on that path; never put
  that path in a grant. Talk to plugins over stdio frames (S6), which need no grant.
- Start each plugin with `env -i` (no secrets inherited), a private `DENO_DIR` and `HOME`, and
  `--v8-flags=--max-old-space-size=<cap>`; expect exit 133 on the cap and treat it as a crash.
- Budget about 20 ms start and 36 MB resident per idle plugin process; pin the Deno version and its sha256.

## F. Follow-ups: dynamic imports, workers, closing the import hole

Same Deno 2.9.9, same `env -i` wrapper. `F` = `--no-remote --no-npm --no-config --cached-only --no-prompt
--allow-read=$P`; scripts in `P` (`f1.ts`, `f1c_*.ts`, `f2*.ts`, `f3*.ts`). Outside files: `O/secret.json`, `O/w.ts`,
`O/mod.ts`; `/etc/hostname`.

| # | Check | Command (short) | Result | Verdict |
|---|---|---|---|---|
| F1a | Dynamic import, literal specifier | `d run $F f3.ts`: `import("/etc/hostname",{with:{type:"text"}})`, `import("../outside/secret.json",{with:{type:"json"}})`, `import("../outside/mod.ts")` | All three OK: `"bronos-omarchy\n"`, `{"s":"OUTSIDE-SECRET-JSON"}`, `"OUTSIDE-mod"` (top level ran) | **Bypass**: a string literal in `import()` joins the static graph, loaded before any read check |
| F1b | Dynamic import, specifier not a literal (run alone, one per file) | `d run $F f1c_*.ts`: `["","etc","hostname"].join("/")` text; char-code-built `/etc/hostname`; computed `../outside/secret.json` json; computed `../outside/mod.ts`; `new URL("file:///.../outside/secret.json").href` json | All NotCapable: `Requires read access to "/etc/hostname"` / `".../w/outside/secret.json"` / `".../w/outside/mod.ts"` | Checked: a run-time specifier goes through `--allow-read` |
| F1c | Same computed forms after the file was already loaded by a literal in the same program | `d run $F f1.ts` (literals first, then computed and `new URL`) | Computed `/etc/hostname`, computed json, `new URL(...).href` json, computed `../outside/mod.ts`: all OK | A file in the static graph can then be imported by any specifier: the check is skipped for loaded modules |
| F2 | Workers from outside the grant | `d run $F f2.ts`, `f2b.ts`, `f2c.ts`: `new Worker(new URL("file:///.../outside/w.ts"),{type:"module"})` (URL object and `.href`), `new URL("../outside/w.ts", import.meta.url)`, a computed `file:///` string | All refused: `Requires read access to ".../w/outside/w.ts"`; the worker's code never ran (no "WORKER FROM OUTSIDE RAN") | Safe: worker entry points are read-checked, literal or not |
| F3a | Flags against F1a | `d run $F <flag> f3.ts` with `--deny-import`; `--allow-import=deno.land:443`; `--deny-read=/etc,$O`; `--lock=$P/lock.json --frozen` (lock made by `deno cache --lock` from `pkgmain2.ts`; it lists only the one remote module, local files are never in a lock) | Every variant: all three imports still OK | No permission or lock flag closes it |
| F3b | Import map as a fence | `--import-map=$S/w/importmap.json` with `{"imports":{"file:///":"file:///__agentloft_blocked__/","file://$P/":"file://$P/"}}` | `f3.ts`: all three `Module not found "file:///__agentloft_blocked__/..."`; static `import "/etc/hostname" with {type:"text"}`: refused at start the same way; the package's own `./lib/mod.ts`: OK | **Closes it** for any path outside `P`, static and dynamic |
| F3c | Import map fence vs links inside `P` | `f3_link1.ts`: `import t from "./link" with {type:"text"}`; `f3_link2.ts`: `import {v} from "./dlink/mod.ts"`; with and without the map | Text import through `./link`: refused both ways (`Requires read access to ".../outside/secret.txt"`). TS import through `./dlink/mod.ts`: **OK both ways** (`OUTSIDE-mod`) | A directory link inside the package defeats the map: the package folder must hold no link pointing out |

Not tried: a `data:` or `blob:` URL module (code the plugin already has, so no read leak), `import.meta.resolve`, and
whether the plugin can widen the map (it cannot load its own `deno.json` under `--no-config`; not otherwise tested).

## Build checks (Step 3.3 build, Deno 2.9.9 pinned by sha256, Linux x86_64 only; nothing ran on macOS)

Flags as the runtime passes them: `env -i` with `HOME`, `DENO_DIR`, `DENO_NO_UPDATE_CHECK=1`, `NO_COLOR=1`, and
`--no-prompt --no-remote --no-npm --no-config --cached-only`.

| Check | Result |
|---|---|
| `AsyncLocalStorage` from `node:async_hooks` under `--no-npm` | Loads; the store survives `await`, `setTimeout`, `setInterval`, `queueMicrotask` and a timer that fires after `run` returned. The cause of a call can follow a plugin's timers. |
| IPv4-mapped IPv6 literals: `[::ffff:127.0.0.1]`, `[::ffff:7f00:1]` | Checked as `127.0.0.1`: a `127.0.0.0/8` deny refuses both |
| Redirects | Rechecked on every hop against the allow list and the deny list: a 302 to a denied port is refused |
| `foo.localhost` | Resolves offline to `::1` (nss-myhostname). Allowed by name it reaches a local server; with the deny list it is refused after DNS (`[::1]`) |
| Port forms in `--deny-net` | `127.0.0.1:<port>`, `[::1]:<port>` and `[::ffff:127.0.0.1]` are accepted |
| `agentloft:plugin` as an import-map key | Works; mapped to the host library's API module |
| The import-map fence of F3b with the package in a folder named `odd name 100% é#` | The package's own imports and `agentloft:plugin` load; a literal import of a file outside is blocked. A daemon test runs this on every `cargo test` (`the_import_map_fences_imports_in_real_deno`) |

Not tested: an AAAA record that answers with a mapped address (it needs a public record), and anything on macOS.

## macOS checks (2026-12-18, Apple M2 Max, macOS 27.3, Deno 2.9.9 aarch64-apple-darwin pinned by sha256)

The first run of anything of Step 3.3 on a Mac. Deno with the runtime's own flags (as in the build checks above, plus
`--no-lock`, `DENO_NO_PACKAGE_JSON=1`, `--allow-read=<package>`, `--allow-write=<data>`, `--allow-net=<host>` and the
deny list `deny_net(7433)` builds: `127.0.0.0/8,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,169.254.0.0/16,100.64.0.0/10,
0.0.0.0/8,localhost,[::1],[::ffff:127.0.0.1],[::],[::ffff:0.0.0.0],127.0.0.1:7433,[::1]:7433`).

| Check | Result | Against Linux |
|---|---|---|
| Net deny after DNS: fetch, `Deno.connect` and a WebSocket to `127.0.0.1`, `localhost`, `[::1]`, `[::ffff:127.0.0.1]`, `[::ffff:7f00:1]`, the LAN address, `169.254.1.1`, `127.0.0.1.nip.io`, `localtest.me`, `foo.localhost`, each with that host on the allow list | All refused (a control run without the deny list reaches the local server) | Same |
| `foo.localhost` | Resolves to `::1`, then `127.0.0.1` (Linux: `::1` only, by nss-myhostname); refused after DNS | Same verdict |
| A 302 from an allowed host to a denied one | The hop is refused (`Requires net access to "127.0.0.1:<port>"`), whether the target is allowed or not | Same |
| Path grants and macOS's links (`/tmp` → `/private/tmp`, `/var` → `/private/var`) | Deno compares the spelling: a grant on `/tmp/x` refuses `/private/tmp/x` and the other way round; `Deno.realPath` answers the `/private` spelling | Differs. Only the runtime's own folders are Deno grants (the package, its data); a plugin reaches files through the daemon's fence, which resolves. Nothing failed on it |
| The import-map fence (`the_import_map_fences_imports_in_real_deno`) | Passes | Same |

The daemon's own macOS paths, as run by the suites:

| Area | Found on the Mac | Now |
|---|---|---|
| The held data folder (`Held::present`) | APFS keeps a removed folder's link count (2) on an open descriptor, and `F_GETPATH` keeps its last name: a data folder removed and made again was taken as still there, so a plugin's grant could reach the new one | Also checked by name: the path `F_GETPATH` gives must still be that folder (`still_named`); fails closed |
| Ending a plugin's programs (the reaper shim) | `proc_listchildpids` answers a count of pids, read as bytes (a shim with one child saw none); a process in a session of its own outlived a stop and the daemon's death | The shim remembers the processes below it (each loop, at most a second apart, and before passing a signal on), stops then kills the group, every process below and every remembered one still alive, walking again until a walk finds none. Left: one made and orphaned between two looks (`docs/backlog/macos-reaper-misses-a-quick-orphan.md`) |
| The memory watch of an install's `git` | Read the group's leader only | Sums the resident size of git's whole process group. The review's case, a commit whose message is 400 MiB of one letter, peaks at 427 MB resident in `git clone`: under the 1 GiB watch on a Mac, where Linux's address-space cap stops it |
| The folder watch (FSEvents) | Merges a path's flags over a short time: a write just after a create comes as created again | The kind never reaches the wire (a backend gets the name and the entry as it is now); the test accepts it |
| `aloft <command>` in a folder named through a link | A project's folder is stored resolved; a `cwd` spelled `/var/...` found no project | Looked up as it resolves too (`project_holding`) |
| Bench (release) | Idle 17.0 MB; echo p99 0.16 ms; flood ping p99 0.10 ms; echo p99 while a plugin is busy 0.33 ms; an idle plugin backend 35.6 MB | Within the person's-machine budgets |
