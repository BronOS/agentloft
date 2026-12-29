# Test plugins

Fixtures for agentloft's own tests, written only against the public plugin API (`agentloft:plugin` in a backend,
`/sdk/1/view.js` in a page). None of them is meant for a person; none ships to users. Tasks may run them, never edit
them: they are QA's, and they test the runtime from the outside.

| Folder | Scope | What it is for |
|---|---|---|
| `test.runtime/` | project | Every runtime path: the views in each host (`panel`, and `file`, the same page as an overlay of the core type `file`), an opener (`probe`: `.probe` files and `Probefile`, in the view `opened`), a made-up mail that takes the person's notes (`item`), actions in every place, settings with grants, storage, secrets, files through the daemon, processes, services, holds, the stop hook. |
| `test.provider/` | app | Provides the `test-echo` service, so a project plugin calls across scopes: `echo`, `whoami`, and with a click handed on (ADR 0063) `front` (its page to the front; `{ item }`: that item's page over the window) and `signIn` (at `provider.test`; `provider-probe seen signIn` tells how it ended). Guest-aware, so ADR 0015's closure can show `test.runtime` to a guest. `daemon/tests/plugins_keep_running.rs` runs a copy with `keepRunning` (ADR 0064). |
| `test.hidden/` | project | A copy of `test.runtime` that does not declare itself guest-aware: a guest must never see any of it. Its command is `probe-hidden`; it uses no service, so it does not join test.provider's group for guests (goal 19 makes a copy that does). |

| `test.agent/` | app | An agent adapter (`qa`, mark `Q`) over the stand-in agent (`testkit/stand-in-agent`, the `agent` setting): it maps hooks one to one (the stand-in names its events after the statuses), keeps the latest reply from the `waiting` hook, has an isolated mode and a home (`QA_HOME`: `~/.qa/auth.json` linked, `~/.qa/config.toml` copied, `skills`), and puts the `secret` setting in the agent's environment. Its command `qa-agent` probes `ctx.agents`. |
| `test.sender/` | project | Sends text to agents: its command `qa-send` (`ctx.agents.send`; an agent runs it from its terminal), its panel's two "Send to agent" buttons (with the page's text, and without: `onSendText` gives it), and a made-up mail overlay (palette: "Open a made-up mail") whose header sends to a new QA tab by default (`qa-send sendto <json|null>` changes or clears that). Keeps every outcome it hears. Carries one skill, `skills/qa-probe`. |
| `test.rooms/` | app | Calls `ctx.rooms` from its command: `qa-rooms <method> '[json arguments]'` (`create`, `open`, `invite`, `send`, `docs.put`, `end` and the rest). For `daemon/tests/rooms.rs` and goal 29. |

`test.hidden/backend/` and `test.hidden/view/` are byte-for-byte copies of `test.runtime`'s; only `plugin.json`
differs. After changing `test.runtime`, copy them again: `cp -r plugins/test.runtime/{backend,view} plugins/test.hidden/`
(a test fails while they differ).

## The probe

A host starts with an empty environment, so a test reaches it through its command:

```
aloft probe <verb> [args...]                         # from a project folder (the local shell)
command.run { run, name: "probe", argv, project }    # from an owner connection, which names the project
```

The answer is one JSON line on stdout: `{ "ok": true, ... }` or `{ "ok": false, "error": { "code", "reason",
"message" } }`; the exit code is 0 or 1 to match. `code: "deno"` means Deno's own sandbox refused (a permission
error), any other code is the daemon's `AgentloftError`.

| Verb | What it does |
|---|---|
| `who` | the `From` of this command, the plugin and its project |
| `seen [kind]` | what the plugin heard, with each `From`: `command`, `view.message`, `views.watch`, `action:<id>`, `view.closed`, `child.status`, `check`, `setup`, `deactivate` |
| `env` | `Deno.env.toObject()` (refused: no `--allow-env`) |
| `read <path>`, `write <path> <text>` | `ctx.files` on the project |
| `read-setting <key> <path>`, `write-setting <key> <path> <text>` | `ctx.files` on a folder from a setting |
| `deno-read <path>`, `deno-write <path> <text>` | raw Deno file calls: only the plugin's own data folder is reachable |
| `import <specifier> [type]` | a computed dynamic import |
| `import-literal etc-hosts\|outside-json\|remote\|npm` | a module with a literal import out of the package (`outside-json` reads `outside.json` beside the package folder) |
| `connect <host:port>`, `deno-fetch <url>` | raw Deno network calls |
| `fetch <url>` | `ctx.net.fetchPublic` |
| `exec <argv...>`, `spawn <argv...>`, `kill <child> [signal]`, `which <name>` | `ctx.processes` (`git` and the `tool` setting are allowed) |
| `storage get\|set\|delete\|list app\|project <key> [json]` | `ctx.storage` |
| `secret get\|set\|delete <key> [value]` | `ctx.secrets` |
| `setting [key]` | `ctx.settings` (for `token`, only whether it is set) |
| `service [method] [json] [to=<plugin>] [hand=true]`, `service-available` | `test-echo` through `ctx.services`; `to` names the provider, `hand` hands the click on (a command has none) |
| `open-view <host> [key] [title=..] [params={..}] [focus=..] [overlay={..}]` | `ctx.views.open`; answers the placement |
| `item <key> <json>` | what the made-up mail of that key says and how it is given: `text`, `waitMs`, `fail`. Open it with `open-view overlay <key> view=item params={"key":"<key>"}` |
| `close-view <key>`, `set-view <key> [title=..] [badge=..]` | the handle of a view opened by `open-view` |
| `list-views` | the placements the daemon holds for this backend (`ctx.views.list()`): found again after a restart |
| `post <json> [instance=<id>]` | a message to the connected pages (`{"t":"open-now","url":..}` and `{"t":"copy-now"}` make the page try an effect without a click) |
| `action <id> <json>`, `presses` | `ctx.actions.update`; the press count per action |
| `notify <text> [level]`, `link <url> [client=..]`, `terminal <argv...>`, `projects` | `ctx.notify`, `ctx.links.open`, `ctx.terminals.open`, `ctx.projects.list` |
| `hold [reason]`, `release <hold>` | `ctx.lifecycle.hold` |
| `mark-on-stop <name>` | the stop hook writes `<name>` (holding the stop reason) into the data folder |
| `crash`, `hang` | answer, then exit with 70 / spin forever |
| `stdin` | the size and sha256 of the command's stdin |
| `sleep [ms]` | waits until aborted (records `command.abort`) |
| `log <text>` | `ctx.log.info` |

The plugins never log a child's output: a child that printed its environment would put its token in the log.

## The panel page

`test.runtime`'s view `panel` shows what the page knows (host, size, access, client, params, backend state, greeting,
reconnects, the last key, the theme, and each tab it was told this window shows) and has buttons a test clicks: Count (a counter only the page holds), Ping
backend, Open link and Copy text (gestures), Open mail A and B (the made-up mail over the window), Provider to the front,
Provider’s order A and B (its page over the window) and Provider that does nothing with it (the click handed on to
`test.provider`), Load a 5 MiB blob, Upload a blob, Probe the sandbox (each line says `open` or `blocked`), Leave this page (a second load of the
frame), Unsaved changes, and Open in-page dialog (Esc closes it first). A nested sandboxed `srcdoc` frame shows a `data:` image.

## The made-up mail

`test.runtime`'s view `item` has `notes` in the manifest: the person's notes on its text, through `takeTextNotes`. Its
buttons draw it again, report words that are not in it (as a page that lies would), and ask to send, which such a view may
not. `probe seen itemText` lists each time its text was asked for; `sendText` and `sendOutcome` must stay empty.

## The page for a file

`test.runtime`'s view `opened` shows what `view.file` gives it: the name, the line, whether it is read only, the text and
the count of bytes (or `refused <code> <reason>`), and what the backend heard. Read again reads both anew; Esc empties
Search first.

## The test agent

`test.agent` starts the stand-in with `--hook <aloft hook argv>`, `--session-id <uuid>` (or `--resume <id>`), the model
and effort, `--skills`, `--isolated`, and `--home-env QA_HOME`. A test sets the `agent` setting to the stand-in's
absolute path, then changes what the adapter answers through its command (kept in the plugin's app store):

```
aloft qa-agent set standIn '{"state":"/tmp/x","flags":["--never-hooks"]}'   # the stand-in's --state and extra flags
aloft qa-agent set trusted false|true|'"hang"'|'"throw"'
aloft qa-agent set detect '<Detected JSON>'
aloft qa-agent set launch|resume '"fail"'|'"hang"'
aloft qa-agent set homeFiles '[{"name":"config.toml","text":"[qa]\nx = 1\n"}]'
aloft qa-agent set hookMs 2500                                               # onHook answers late
aloft qa-agent set <key>                                                     # back to the default
```

| Verb | What it does |
|---|---|
| `who`, `seen [kind]` | the `From` of this command; what the adapter was asked (`detect`, `launch`, `resume`, `hook`, `trusted`, `latestReply`, `sendOutcome`, `command`) |
| `kinds`, `list [project=]`, `watch [project=]`, `watched` | `ctx.agents` reads; `watch` collects into `watched` |
| `open [agent] [model=] [effort=] [place=] [project=]` | `ctx.agents.open`; answers the terminal |
| `send <terminal> <text> [wait=<ms>]`, `cancel <id>`, `outcomes` | `ctx.agents.send`, its handle's `cancel`, and every outcome heard (by handle and by `onSendOutcome`) |
| `reply <terminal>` | `ctx.agents.latestReply` |

`plugins/test.agent/test/` is the adapter's pure part: `deno test --no-config --no-remote --no-npm plugins/test.agent/test/`.
