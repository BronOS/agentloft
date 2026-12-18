# 0031. Guests see plugin views only as main-area tabs, of guest-aware plugins the owner made visible

Status: accepted (2026-12-17, Step 3.3 design). Refines ADR 0015 (the closure stays).
Changes two rows of `docs/v1-invariants.md`: a plugin that is not guest-aware is hidden, with no one-way channel.

## Context
ADR 0015 decides which plugins a guest may see at all: a static closure over service links. It did not say where a
guest sees a view or what a plugin must do to be shown.

v1 gave a read guest of a plugin not written for guests a one-way, display-only channel, and the v1-invariants rows
kept that. In the Step 3.3 design three memos kept it and one proposed hiding such plugins. The one-way channel is a
second code path in the view channel: the page loads and gets data the backend sends to "a view", from a backend
whose author never thought about a guest.

Step 3.2 shows a guest the main area only: zones, slots and overlays are refused for a guest today.

## Decision
- **Guest-aware is declared.** A plugin without `guests: { aware: true }` in its manifest is hidden from guests: no
  view, no page file, no count, no one-way channel. Becoming aware in an update is a widening and asks again
  (ADR 0030).
- **Visible is the owner's.** A guest-aware plugin stays hidden from guests in a project until the owner marks
  it visible there; a plugin that is not aware cannot be marked. From a desktop window the mark needs the system's
  own dialog, since it widens what guests see. In Step 3.3 only guests invited to all of a project's tabs see
  plugin views.
- **Where.** A guest sees plugin views only as tabs in the main area, as terminals today; never in a zone, a
  slot or an overlay.
- **A hidden view leaves its tab group's name.** A guest of all tabs sees a group's name as before when a view in it
  is hidden from them: a name that vanished whenever a view joined the group would be a channel from the plugin to
  the guest.
- **The closure (ADR 0015)** is one pure function over the plugins on in the project and the visibility marks,
  recomputed on every change and property-tested: adding a hidden linked plugin never widens what a guest sees. Two
  plugins are linked when one uses or collects a service the other provides, and every provider on in the project
  counts, not only the picked one, so a provider pick never widens what a guest sees either (coarser than the picks
  ADR 0015 named, failing closed). A whole linked group is seen, or none of it. When the closure shrinks, the guest's
  views are closed and their ticket dies before the next message (ADR 0028). When it grows, connected guests get the
  gained views with the new layout. A plugin marked visible that the closure still hides says so to the owner, naming
  the plugins that hold it back.
- **Always, for a guest:** a projection never carries a view's `params` (the backend tells the page what it needs on
  connect); no actions; no links and no clipboard; a guest's cause cannot spawn, send to an agent, write a file,
  sign in, open a terminal or offer a transfer (ADR 0024). The
  backend sees every instance with a daemon-attested `From` saying guest, read or write.

## Alternatives
- **A one-way channel for plugins that are not aware** (v1's rule; not chosen): two paths to test, and what a guest
  sees then depends on what a backend happens to post.
- **Plugin overlays and panels for guests** (not chosen): the layout's refusal would open up for views, and a read
  guest's "close" would have to hide only their own copy.

## Consequences
A guest misses even a harmless read-only view until its author marks the plugin aware. A plugin that is aware must
handle `From` on every message; the SDK's guide says so. Guests of Step 4's Reviewer will not see a review opened as
an overlay, as they did in v1. Foundations §2, §3; v1-invariants rows "Read guests of a plugin that is not
guest-aware…" and "Owner views always get a copy…".
