# 0018. The adapter provides an agent's latest reply

Status: accepted (2026-12-15, Oleg, UX open questions)

<!-- Draft for docs/decisions/0018-adapter-latest-reply.md. My scope is docs/ux/, so the lead moves it there and adds
     the method to foundations §4's adapter list (next to onHook), as the project's ADR rule asks. -->

## Context
Oleg uses a button on an agent's terminal that opens the agent's latest reply in an overlay, where he selects text,
adds notes and sends them back. That matters most when the reply asks several questions at once. The button and the
overlay belong to a plugin (Reply notes). The question was where the reply's text comes from. Today an adapter
returns only `{ status, sessionId, title }` from `onHook` (ADR 0005), and nothing else can read the conversation.

## Decision
Adapters may provide one more, optional method:

```
latestReply(sessionId) → { markdown, at, turnId } | null
```

A plugin calls `ctx.agents.latestReply(terminal)`. The daemon routes the call to the adapter that claimed that
terminal, the same way it trusts an adapter's status only for terminals that adapter launched. A terminal with no
adapter, an adapter without the method, an adapter that is down, or a `null` result all mean "no reply". The plugin
then shows no button on that terminal, and nothing for it in the terminal actions list. Notes go back to the agent
as one message through the send gate, and the send settles once (ADR 0016).

## Alternatives
- **A transcript reader in the daemon** (not chosen): core would name agents and their file formats, which ADR 0005
  rules out.
- **Reading the terminal screen** (not chosen): it loses everything above the visible area and turns Markdown into box
  drawing. A long reply with several questions is exactly what the overlay is for, and exactly what this gets wrong.
- **The plugin reading the agent's files itself** (not chosen): it would need `files` access outside the project
  (`~/.claude` and the like), wider than any plugin should get.

## Consequences
The adapter contract widens by one optional method. Adapters that do not have it keep working, and their terminals
simply have no reply button. Claude Code's adapter reads the session's own transcript, and Codex's adapter does the
same in Step 3 to prove the method. `turnId` lets a plugin see that the reply changed since it last read it.
Foundations §4.
