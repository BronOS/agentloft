# 0016. Room mark on at join; every send settles once

Status: accepted (2026-12-15, open questions round). Amended by ADR 0036: no send is dropped because the person
typed (a draft holds it); the drop reasons are ADR 0033's.

## Context
Two agent-messaging details were open: the default of the room's auto-delivery mark, and how a plugin (such as Notes)
learns whether a send reached the agent.

## Decision
- **Room mark (C):** on at every join (as v1 today), the person's alone to turn off. The draft bit still holds a paste
  until the next prompt; delivery stays pull-only behind the send gate.
- **Send outcome (G3):** every send through the gate returns a handle that settles once: delivered, dropped (typed,
  closed, queue cleared) or refused. The caller, plugin or view, gets the event.

## Alternatives
- Start unmarked (not chosen); v1's behaviour for the mark and for a core-kept delivered/dropped record.

## Consequences
A plugin owning notes needs no persisted delivery event of its own. Foundations §4.
