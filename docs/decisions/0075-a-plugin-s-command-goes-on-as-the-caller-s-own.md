# 0075. A plugin's command goes on as the caller's own

Status: accepted (2026-12-29; Oleg chose it for Vault). Adds to ADRs 0024 and 0034.

## Context
An agent should run `gh pr list` with a token that Vault keeps, once the person said yes, without the token in its chat, its arguments or a
file. A plugin's command answers with text. Were Vault's backend to run `gh`, the command would leave the agent's sandbox and folder, and a
plugin may not run a project's own programs. Were the token printed, the agent would have it.

## Decision
The answer to `command.run` may have `run: { env, hide }`. `aloft` then starts what the caller typed after the first `--`, as its own child: in
the caller's folder, environment, terminal session and sandbox, with its input, and ends with its exit code.

- **The plugin gives values and chooses nothing.** What runs is the caller's own words. A variable may be given only when the caller named it,
  as `NAME=…` before `--`. So no plugin can start a program, or set `PATH` under one. The daemon checks it, and `aloft` again: one function,
  `CommandGoesOn::check`.
- **Only an agent or a shell** gets such an answer. An owner's window and a plugin's program have no place where a command could go on, and
  would only be handed the values.
- `aloft` replaces the texts in `hide` in what the command prints, also when they come in pieces, by `[hidden by <name>]`.
- The values are in no log, error or file of agentloft's; their `Debug` says the names alone.

No right in the manifest: with it a plugin can do less than with what it may print anyway.

## Alternatives
- The plugin names the program too: then any plugin could run anything as the agent, outside its fence.
- The daemon runs the command: it would leave the agent's sandbox too.
- `aloft` writes the value into a file for the command: a copy on the disk, and a race to delete it.

## Consequences
This keeps a secret out of a chat and a log by accident, not from an agent that is out to get it. The command can read its variables and
show them in another form; `gh` may be a script the agent wrote; and an agent can speak to the socket in `aloft`'s place and read the
answer. What the person can judge is whether to let this agent use this secret at all. No text may promise more.

The command's output is a pipe, not a terminal: a program that draws a screen or asks for a password on it does not work this way.
