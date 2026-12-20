# 0035. The owner's agent in an untrusted folder starts normally

Status: accepted (2026-12-20, Step 3.4 design; Oleg's D3, with the lead's D9 and D35). Amends ADR 0011 (B3): an
untrusted folder no longer makes the owner's agent isolated. Adds to foundations §4.

## Context
ADR 0011 said: an adapter answers `trusted(folder)` from the agent's own config, and an untrusted or unknown folder
means isolated mode, for every agent. That rule came from v1, where it guarded `claude -p`, which shows no trust
dialog. An interactive agent in a terminal asks its own trust question in the tab. Isolating the owner's agent in
every folder its CLI has not seen would cripple every fresh clone, which is most of them.

## Decision
- **The owner's agent starts normally** in any folder, and its CLI asks its own trust question in the tab. Core
  never asks `trusted` for it.
- **Guest-started work in a folder the agent does not trust is refused**, as the approved Settings mock-up says. An
  isolated start (ADR 0034) asks the adapter `trusted(folder)` first, with 2 s to answer; only `true` passes, and an
  error, a refusal or no answer refuses the start (`Untrusted`) before the adapter is asked to launch. An adapter
  without an isolated mode refuses such a start outright (`NoIsolatedMode`).
- **An adapter that cannot read its agent's config answers false.** The bundled Claude and Codex adapters do: the
  trust entries sit in `~/.claude.json` and `~/.codex/`, which a plugin's file fence refuses (dot files and folders
  under the home).

## Alternatives
- **Isolated, as ADR 0011 was written** (not chosen): safe for `-p`, needless for an agent the person watches answer
  its own trust question.
- **Isolate guest-started work in an untrusted folder rather than refuse it** (ADR 0011's rule; not chosen): the
  approved mock-up refuses it, and a guest has no reason to start work in a folder the owner never trusted.

## Consequences
With the bundled adapters every isolated start is refused in Step 3.4; with read-only guests none is asked for
(ADR 0034). A later adapter that can read its CLI's trust may allow them. Settings › Agents has no "Trust" group: the
bundled adapters cannot read the CLIs' trust, and there is no wire shape for it. Codex asks its trust question at each
start for a folder the person never trusted in their own Codex, because its answer lands in a file of the private
home that core re-makes (ADR 0037).
