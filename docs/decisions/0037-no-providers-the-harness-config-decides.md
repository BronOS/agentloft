# 0037. No providers in agentloft: the agent's own config decides, carried into a home core builds

Status: accepted (2026-12-20, Step 3.4 design; Oleg's D6 and D2, with the lead's D19, D27–D29, D34 and D54). Adds to
foundations §4 and §5. Amended by ADR 0038: the person's own hooks keep their trust in a Codex home.

## Context
The first Step 3.4 mock-ups had a Provider between Agent and Model (Codex through OpenRouter, a local model), with a
key kept by agentloft. Oleg: "If the question is about harness, then what about PI or oh-my-py, i think this is has
to be a user choice and not our app. When user wants to use claude/codex harness with open router model, he can
configure the harness not our app."

The person's harness config then has to reach the agent agentloft starts. For Claude it does by itself: `--settings`
layers over the person's own files. Codex is harder. It runs a hook only when the home's `config.toml` holds that
hook's trust hash (hooks given with `-c`, or a `hooks.json` with no hash, are skipped), so agentloft's status hooks
need a Codex home of their own. And a home an adapter's backend builds is one it can read, including the person's
`auth.json` through a link, since Deno follows links out of a granted folder (ADR 0026).

## Decision
- **No provider anywhere in agentloft**: not in the + menu, Settings › Agents, `detect()`, the launch input,
  `ctx.agents.open`, the record or the protocol (`no_agent_type_names_a_provider`). The agent uses whatever its
  harness's config says. Another harness (Pi, oh-my-pi) is its own adapter plugin on the same API (ADR 0033).
- **A home is a manifest entry that core builds** (`contributes.agent.home: { env, link, copy, skills }`), never the
  adapter: one folder per terminal under `<data>/agents/<adapter>/homes/<terminal>/`, outside every plugin's fence.
  The adapter only names files to add (`homeFiles`). The approval words name the paths ("Reads your … (linked) and …
  (copied)"), and an update that adds a path or turns a copy into a link asks again.
- **Codex's home**: `env: CODEX_HOME`, `auth.json` and `plugins/` linked to the person's (the plugins their copied
  config enables), `config.toml` copied byte for byte but for its re-rooted trust keys (ADR 0038; their settings,
  providers, MCP servers and trust entries come along), `skills/` from core's skill folder. The adapter adds its
  `hooks.json` and a `[hooks.state."<home>/hooks.json:<event>:0:0"] trusted_hash` table per event, computed from the
  hook's content and merged into the copied `config.toml` as TOML data. The person's own hooks keep the trust they had
  at home: their trust keys are re-rooted into the home (ADR 0038). Core re-makes only these names at each start and
  keeps the rest, so Codex's sessions in the home resume.
- **No token through config.** Codex strips variables whose names hold `TOKEN` from its tool commands; the Codex
  adapter sets nothing in `shell_environment_policy`, and the peer rule (ADR 0034) identifies its `aloft`. The Claude
  adapter leaves `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB` as the person set it: with it on, Claude strips credentials
  from its tool commands, and the peer rule identifies its `aloft` as it does Codex's. On Linux it also runs Bash
  in a PID namespace of its own, where the ancestry may not reach the run; an `aloft` from there is nobody, which is
  the person's choice.
- **Isolated**: links only, nothing of the person's config.
- **If the `auth.json` link does not survive a token refresh**, the fallback is a separate "sign in to Codex for
  agentloft" login, decided before the cut from `scripts/check-agent-clis` (it asks before that one step, because the
  person's own `codex` may be signed out and need `codex login` again).

## Alternatives
- **Provider entries and keys in agentloft** (the old mock-up; not chosen): agentloft would track every harness's
  endpoints and keep their keys, and a harness that is not Claude or Codex would not fit.
- **The person's `~/.codex`, with agentloft's hooks trusted once by hand** (not chosen): it writes into the person's
  config, and a hook Codex has not trusted never runs.
- **A home with nothing of the person's but this folder's trust** (not chosen): the agent would lose their providers
  and MCP servers, which is the point of this ADR; and filtering their file would make core parse Codex's own tables.
- **The adapter builds the home in its own data folder** (not chosen): its backend could read `auth.json` through the
  link and any secret in the copied config.

## Consequences
What the person configured for Claude or Codex is what their agentloft agents use, and agentloft keeps no provider
keys. An isolated Claude runs with `--restricted`, which ignores the person's settings: if they reach models only
through their settings (a gateway), an isolated Claude cannot. The person's own `codex resume` does not list sessions
kept in agentloft's homes. A home's variables name a path on disk only; whatever runs there runs as the person, with
settings the adapter chooses, and the approval words say so ("starts … as you, with settings it chooses").
