# 0045. Codex runs `aloft room` outside its sandbox, without asking

Status: accepted (2026-12-22, Step 3.5; Oleg approved it with the design of rooms).

## Context
Codex's sandbox refuses a connection to agentloft's local socket (probed on Linux with codex-cli 0.179.0; on macOS by
the owner's run of `scripts/check-agent-clis`). So Codex asked the person about every `aloft` command, and a Codex agent
in a room would have asked at each message.

## Decision
- The Codex adapter writes one file into the private home it already has, `rules/agentloft.rules`, with one rule: a
  command that starts with `aloft room` runs outside the sandbox without a question. Never for an isolated agent, and
  `~/.codex` is not touched.
- **An adapter says so before it is approved.** The manifest gets `contributes.agent.home.allows`, a closed list whose
  only value is `"aloft room"`, and the approval page puts it in plain words.
- Not covered: `aloft agent` and `aloft browser`. They start programs and open addresses, which Codex should ask about.

## Alternatives
- **Open the socket in Codex's sandbox** (not chosen): it needs Codex's managed network proxy, on macOS only, and gives
  every `aloft` command at once.
- **Leave the question** (not chosen): the person would approve each message.

## Consequences
A Codex agent can message the members of its own room, and `--file` can read a file the person can read, both without a
question. Codex checks the parts of a plain `&&` or `|` chain one by one; a command with a redirection does not match.
Checked: Codex's own rule checker, on Linux. Not checked until `scripts/check-agent-clis` is run by hand: that a real
Codex session reads the rule from that home. If it does not, Codex goes on asking and nothing else changes.
