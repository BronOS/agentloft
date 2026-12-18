# Test plugins

Fixtures for agentloft's own tests, written only against the public plugin API (`agentloft:plugin` in a backend,
`/sdk/1/view.js` in a page). None of them is meant for a person; none ships to users. Tasks may run them, never edit
them: they are QA's, and they test the runtime from the outside.

| Folder | Scope | What it is for |
|---|---|---|
| `test.runtime/` | project | Every runtime path: the views in each host (`panel`, and `file`, the same page as an overlay of the core type `file`), actions in every place, settings with grants, storage, secrets, files through the daemon, processes, services, holds, the stop hook. |
| `test.provider/` | app | Provides the `test-echo` service (`echo`, `whoami`), so a project plugin calls across scopes. Guest-aware, so ADR 0015's closure can show `test.runtime` to a guest. |
| `test.hidden/` | project | A copy of `test.runtime` that does not declare itself guest-aware: a guest must never see any of it. Its command is `probe-hidden`; it uses no service, so it does not join test.provider's group for guests (goal 19 makes a copy that does). |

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
| `service [method] [json]`, `service-available` | `test-echo` through `ctx.services` |
| `open-view <host> [key] [title=..] [params={..}] [focus=..] [overlay={..}]` | `ctx.views.open`; answers the placement |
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
reconnects, the last key, the theme) and has buttons a test clicks: Count (a counter only the page holds), Ping
backend, Open link and Copy text (gestures), Load a 5 MiB blob, Upload a blob, Probe the sandbox (each line says
`open` or `blocked`), Leave this page (a second load of the frame), Unsaved changes, and Open in-page dialog (Esc
closes it first). A nested sandboxed `srcdoc` frame shows a `data:` image.
