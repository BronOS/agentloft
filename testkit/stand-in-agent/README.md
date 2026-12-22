# stand-in-agent

A small program that plays a coding agent in a terminal, for agentloft's own tests. It never calls a model. Tests
start it where `claude` or `codex` would run (a daemon test, an e2e spec), so the real CLIs never run in a test daemon.

It runs in one of three ways:

- **Direct** (no `--as`): driven by the `test.agent` plugin. Hooks are `--hook '<argv as JSON>'` with the event
  appended; the events are the status names (`waiting`, `busy`, `needsYou`). It also takes `--session-id`,
  `--resume`, `--model`, `--effort`, `--isolated` (only noted), `--skills <dir>` (listed as the CLIs list theirs) and
  `--home-env <NAME>` (the entries of the home that variable names go into `home.json`).
- **`--as claude`**: takes Claude Code's flags (`--session-id`, `--resume`, `--settings <json or file>`,
  `--plugin-dir`, `--model`, `--effort`, `--restricted`, `--strict-mcp-config`, `--tools`, `--version`, `--help`,
  `auth status`) and runs the hook commands from `--settings` with Claude's event names and payload fields.
- **`--as codex`**: takes Codex's (`--version`, `--help`, `resume --help`, `login status`, `debug models`,
  `resume <id>`, `-m`, `-c`, `-s`, `-a` and their long forms, `--no-daemon`; its help lists the sandbox and approval
  values, as the real one does), runs the hook commands from `$CODEX_HOME/hooks.json`, lists `$CODEX_HOME/skills/`, keeps its
  session as `$CODEX_HOME/sessions/YYYY/MM/DD/rollout-<ts>-<id>.jsonl`, and, as Codex does by default, runs hooks
  and tool commands without any variable whose name holds `TOKEN`. As the real one does, it runs its SessionStart hook
  only with the first prompt, never at launch (at resume too).

A flag it does not know stops it with exit 2, as the real CLIs do. The tests reach `claude` and `codex` through
wrapper scripts (`exec <stand-in> --as claude --state <dir> "$@"`), never links.

## Its own options

| Option | What it does |
|---|---|
| `--state <dir>` | where it keeps sessions and logs (also `$STAND_IN_STATE`); without it, nothing is kept |
| `--fixtures <dir>` | recorded texts: `help.txt`, `resume-help.txt`, `version.txt`, `login-status.txt`, `debug-models.json`, and payloads `<Event>.json` |
| `--script <file>` | scripted turns (below) |
| `--never-hooks` | sends no hook at all |
| `--ignore-hup` | outlives its terminal (a daemon killed hard), until killed or its time cap |
| `--no-paste-mode` | never turns bracketed paste on |
| `--max-turns N`, `--max-hooks N`, `--max-secs N` | the caps (defaults 200, 500, 900): past one it exits 3 with `cap: <name>` on stderr |
| `--stand-in-sources` (alone) | prints the hash of the sources it was built from (`build.rs` stamps it; `sources.rs` computes it over the `.rs` files under `src/`, `Cargo.toml`, `build.rs`, itself and the workspace's `Cargo.lock`); the daemon's tests compare it with the tree's and fail with `cargo build -p stand-in-agent` when they differ |

## On screen

A banner (`stand-in <persona> session <id> model <m> effort <e>`), the skills it found, `resumed <id> after N turns`
on a resume, then the prompt `> `. It turns bracketed paste on (`ESC[?2004h`) at the prompt.

Keys: text echoes; Backspace deletes; Enter submits; Ctrl-C clears the line (and interrupts a turn); Esc interrupts a
turn; Ctrl-D on an empty line exits 0. A bracketed paste goes into the line and into the paste log.

## A turn

A submitted line sends the prompt-submit hook (busy), runs the turn, prints the reply, then sends the stop hook
(waiting) with the reply as `last_assistant_message`. Turn N follows the script's entry N when there is one, else the
line itself is read as a command:

| Line | The turn |
|---|---|
| `ask` | a permission ask: the permission hook (needs you), `Allow? [y/n]`; `y` runs the tool hooks, `n` does not |
| `run <shell command>` | a tool call: tool hooks, the command run by `sh -c`, its output printed |
| `sleep <ms>` | busy that long (Esc or Ctrl-C interrupts it) |
| `reply <text>` | answers that text |
| `hook <event> [json]` | sends one hook with that event and extra payload fields, nothing else |
| `exit [code]` | the session-end hook, then exits |
| anything else | answers `echo: <line>` |

A script is JSON: `{"turns": [{"reply": "…", "ask": true, "run": "…", "sleepMs": 0, "exit": 0}]}`; each field optional.

## Files under `--state`

`<state>/<session>/`: `argv.json` (its own argv), `paste.log` (one JSON object per line: `{"paste"}` for each paste,
`{"submit", "busy"}` for each Enter), `hooks.log` (one line per hook: event, exit code, its output), `tools.log`,
`skills.json`, `home.json`, `session.json` (turns and texts; not for `--as codex`, which keeps its session in
`$CODEX_HOME`). `<state>/pids/<pid>` holds the session id.

## Tests

`cargo test -p stand-in-agent`: it runs the binary in a real pty.
