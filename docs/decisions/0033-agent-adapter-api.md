# 0033. The agent adapter API: what an adapter answers and what core owns

Status: accepted (2026-12-20, Step 3.4 design and spec review; decisions D10–D24, D27–D31, D35, D38, D40–D42, D47 and
D53 of the run; `quietUntilPrompt` and `deliveryNotStarted` came in the build, from Codex's quiet start and a review).
Refines ADR 0005 (no `setup` call: core builds the skill folders and every adapter home). Amends ADR 0018 (the latest
reply comes from the Stop hook, never the transcript). Adds to ADR 0025 (plugin API 1.0) and to foundations §4 and §5.

## Context
ADR 0005 made adapters plugins and named their methods (`launch`, `resume`, `onHook`, `setup`) without their shapes.
Before 1.0 is cut, the shapes have to be fixed: an adapter written against them must not break later. Three things
decided them.

Core must keep everything that must be the same for every agent (the status a tab shows, the send gate, who may do
what), or each adapter would get it slightly wrong. Codex runs a hook only when its home's `config.toml` holds that
hook's trust hash, so Codex needs a home of its own; a Deno backend follows links out of a granted folder (ADR 0026),
so an adapter that built that home could read the person's `auth.json` through the link. And the transcripts that
ADR 0018 planned to read sit in dot folders under the person's home, which a plugin's file fence refuses, in a format
both vendors call unstable.

## Decision
**The manifest entry**, `contributes.agent`, app scope only:
`{ id, label, mark, refuses?, isolated?, replies?, home? }`. `id` matches `[a-z][a-z0-9-]{0,31}`; `label` at most 40
characters; `mark` one visible grapheme (the menus' glyph); `refuses` at most 8 one-character prefixes that core
refuses on top of its own `/ ! # &` (an adapter adds, never removes); `isolated` says it has an isolated mode;
`replies` says it answers `latestReply`. There is no program field: the programs it starts must be in its approved
`capabilities.run`.

**The home**, `home: { env, link?, copy?, skills? }`: core builds one folder per terminal,
`<data>/agents/<adapter>/homes/<terminal>/` (0700), outside every plugin's fence, and sets `env` to it. `link` and
`copy` are at most 8 paths each under `~/`; each lands at the home's top by its last name. A link points at the person's
file; a copy reads a regular file of at most 1 MiB, byte for byte but for a `.toml`'s re-rooted keys (ADR 0038).
`skills` names the subfolder that gets core's skill folder. At each launch and resume core re-makes only the names it
owns (temp name, then rename) and leaves what the CLI wrote, so a session survives; the home goes when the tab closes,
and homes of tabs no longer kept are swept at start. A missing source is skipped and logged. An isolated run gets links
only.

**The backend**, `definePlugin({ agent: { detect, launch, resume, onHook, trusted, latestReply? } })`:
- `detect()` (10 s) → installed, version, signed in, models, efforts, a note, or `unusable` with words. Core caches
  it in the store, refreshes it at daemon start, on approval or enable, on a settings save and on "Check again", and
  never waits for it to start an agent. A named model or effort must be in the cached lists; `default` always is.
- `launch(input)` and `resume(input + sessionId)` (10 s) → `{ argv, env?, sessionId?, title?, homeFiles?,
  quietUntilPrompt? }`. The input is `{ project, folder, terminal, model?, effort?, isolated, skills?, home?, hook }`:
  `skills` is the skill folder (none when isolated or empty), `home` the folder core is about to build, `hook` the argv
  of `aloft hook`. A resume is never told a model or an effort. `homeFiles` are `{ name, text }`, at most 16 and 256 KiB
  in all, names relative with at most 3 parts: a linked name is refused, a copied `.toml` is merged as TOML data after
  its keys under the person's folder are re-rooted to the home (ADR 0038; the adapter's value wins on a leaf, and its
  table whose key names a path in the home replaces the copy's whole; a copy that does not parse refuses the launch with
  words naming it), another copy gets the text appended, any other name is created 0600. `quietUntilPrompt: true` says
  the CLI runs no hook before its first prompt (Codex): until that run's first report, core watches its terminal and
  shows it `waiting` once bracketed paste is on (its prompt is up), so a text sent at once goes in as that prompt. There
  is no separate setup call.
- `onHook({ event, payload?, cut?, terminal, sessionId?, project })` → `{ status?, sessionId?, title? }`. No text
  field: nothing an adapter writes reaches the agent through a hook. An adapter reports only `busy`, `waiting` or
  `needsYou`; any other word is ignored and logged once. The bundled adapters ignore a subagent's events, except its
  questions to the person (Claude: a permission request, an elicitation, AskUserQuestion; Codex: a permission
  request), which they report as `needsYou`, then `busy` at that subagent's next tool use.
- `trusted(folder)` (2 s) → whether the agent's own config trusts the folder; asked only before an isolated start
  (ADR 0035). An error or no answer is no.
- `latestReply({ sessionId, terminal })` (5 s) → `{ markdown, at, turnId } | null`. Its source is the Stop hook's
  last message, which the adapter keeps in its own storage. There is no transcript reader.
- `agent.prepare` is a reserved call name, kept for a call after core builds the home, should a CLI need one.

**What core owns**, the same for every agent:
- **The record**: the claim (adapter, agent, model, effort), the origin (ADR 0034), `isolated`, the latest session id,
  the run, and the run's leader pid with its start time. Never the adapter's argv or env: each start asks again.
- **The launch checks**: argv[0] in the approved `run` (resolved on the login shell's PATH to a real path), at most 256
  arguments and 128 KiB, no NUL; env names refused as for a plugin's programs (`PATH`, `LD_*`, `DYLD_*`, `AGENTLOFT_*`)
  plus the home's own variable, at most 64 and 32 KiB; the off switches refused anywhere:
  `--dangerously-skip-permissions`, `--dangerously-bypass-approvals-and-sandbox`, `--dangerously-bypass-hook-trust`,
  `--yolo` and `--allow-dangerously-skip-permissions`; `--permission-mode bypassPermissions`, `--sandbox`/`-s
  danger-full-access` and `--ask-for-approval`/`-a never` (the value next to it, after `=` or joined); `-c`/`--config`
  setting `sandbox_mode` to `danger-full-access` or `approval_policy` to `never` (quoted or not, a profile's too). Core
  adds PATH (`<data>/bin` first, holding only the daemon's own `aloft`), the home's variable and the terminal's token
  after the checks. A session id must match `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`.
- **The status**, one precedence, first match wins: the run ended → `exited`; resuming → `starting`; no adapter claims
  it → `unknown`; the adapter off, restarting or failed → `unknown`; held hooks still replaying → `unknown`; no report
  30 s after the start → `unknown`, unless a quiet run's prompt is up; core's own `busy` after a delivery, until the
  adapter reports again, or for 10 s when it reports no `busy` (the tab then says `deliveryNotStarted`, unless the
  person pressed Enter or Ctrl-C there after the delivery); else the adapter's last report; before the first, `waiting`
  once a quiet run's prompt is up, else `starting`. Statuses are camel case on the wire (`needsYou`). The gate alone
  also holds delivery after the person's own submit until a turn begun after it has ended, or 3 s when none begins (ADR
  0039). `TabAgent.why` gives the reason to the owner.
- **The hook path**: `aloft hook <event>` reads stdin only when it is not a terminal, sends at most 1 MiB of payload
  (over it, the event alone with `cut`), prints nothing and exits 0 within 2 s whatever happens. The daemon answers it
  once the hook is queued on its terminal's serializer, never after the adapter; the adapter's call has 2 s (the host
  gives `onHook` 1.5 s). Each terminal's queue holds at most 64 hooks and 2 MiB of payload; past it the oldest payload
  is cut, then the oldest hook dropped, logged once. While the adapter restarts or has failed, hooks wait and replay
  in order; while it is off they are dropped.
- **The skill folders**: per adapter and project, `<data>/agents/<adapter>/skills/<project>/<hash>/agentloft/skills/
  <plugin>.<skill>/`, named by a hash of their content, never rewritten, removed when no live run uses them. Text files
  only, copied without following links, 64 files and 1 MiB a skill; a skill that breaks a rule is skipped whole.
- **The send gate** and its outcomes (foundations §4, ADR 0036), and **who may do what** (ADR 0034).
- **The adapter's life**: a hold per running agent keeps its backend up; restore starts it. Agent ptys are never the
  adapter's children. Turned off while agents run, they keep running as `unknown` and their queued texts drop
  (`adapterOff`).
- **Restart**: an agent tab with a session id comes back `resuming` and is resumed after the daemon listens, four at
  a time. An earlier run still alive (the daemon was killed) is ended and awaited first (5 s); one that does not end
  is never resumed. A resumed run that exits within 10 s offers "Start a new session".

**For plugins that drive agents**, `ctx.agents` (rights `agents.read`, `agents.open`, `agents.send`): `kinds`,
`list`, `watch`, `open`, `send` → a handle `{ id, outcome, cancel }`, `latestReply`, and `onSendOutcome` for the
outcome of a send whose handle is gone. The outcome reaches the sender as an answered `sendOutcome` call, which starts
a backend that idled out, at most once, never to a plugin that is off. A page's `view.sendToAgent({ text?, to? })`
opens the person's own Send popover; with no text, the daemon fetches it from the backend's `onSendText` under a send
id it minted.

**Bundled adapters**: `agentloft.claude` and `agentloft.codex`, and `agentloft.reply` for the latest reply's button.
They use only the public API. They are found beside the daemon, listed in the + menu from their manifest alone, and
never started before the person approves them, the first time they are used.

**Right at the cut** (a change later breaks plugins): the manifest entry with `home` and `skills`; the backend's
shapes above, with no text in the hook answer and `LaunchInput.home`; `ctx.agents` with `onSendOutcome`; the
`sendOutcome` call; the status names; `TabAgent` and what a guest sees of it (ADR 0034); `SendOutcome.reason` and its
values; the session id's shape; text-only skills. How the bundled adapters drive their CLIs is theirs and may change
after the cut.

## Alternatives
- **The adapter builds its home in its own data folder** (not chosen): its backend could read the person's
  `auth.json` through the link and any secret in a copied `config.toml`.
- **Core builds a Codex home by name** (not chosen): core would name an agent, which ADR 0005 rules out.
- **`onHook` returns text for the CLI's stdout** (not chosen): the hook would be a way into the agent beside the gate.
  The CLIs take empty output with exit 0 as success.
- **An optional `status()` asked when an adapter returns** (not chosen): replaying buffered hooks needs no more API.
- **The transcript as a fallback for the latest reply** (not chosen, a change from ADR 0018): a plugin cannot read
  `~/.claude` or `~/.codex`, and the format is not stable. `aloft hook`'s payload cap went to 1 MiB instead, so long
  replies arrive whole.
- **A `setup(project)` call** (ADR 0005, dropped): what it wrote (hooks, skills) is now the launch's argv, the
  `homeFiles` and core's skill folder, so nothing is written into the person's or the project's config.

## Consequences
A new agent is a plugin on this API and needs no daemon release; core still never names one (the Claude- and
Codex-specific facts live in `bundled/`). The latest reply is lost for a turn that ended while the daemon was down,
and comes back with the next turn. Queued texts are memory only and are lost at a daemon restart. Core's `busy` holds
until the adapter reports again, so a paste that starts no turn leaves the tab busy with its queue shown. The facts
the bundled adapters rest on are checked on the real CLIs only by `scripts/check-agent-clis`, by hand. The guide's
"Writing an adapter" section is the author's view of this ADR.
