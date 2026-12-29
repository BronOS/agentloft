# 0073. A page may know which tab its window shows

Status: accepted (2026-12-29; Oleg asked for it, for the Team dashboard). Widens foundations §3 "A view knows its host only
through a `host` field and its size", and what ADR 0025 says of the right `terminals.read`.

## Context
A room's pane marks the member whose tab this window shows. Team's dashboard lists the same people and wants the same mark. Which
tab is on show is each window's own, and the daemon does not know it: two windows may show different tabs.

## Decision
- **`view.onShownTab(handler)` in the page module.** The handler gets the terminal on show, or `null`: once with the current one,
  then on every change. The window tells the page on its port; the daemon and the plugin's backend have no part in it. A page
  that tells its backend says it of one window.
- **One rule for the room and for pages** (`ClientView.shownTab`): of the terminals that the selected tab draws, the one the person
  chose last, also while they are in a panel, an overlay or a pane with no terminal. A terminal in a panel or an overlay is
  not a tab, so it is never the answer.
- **Only with the right `terminals.read`**, of the very version whose page it is: the daemon says it with the page's address
  (`view.attach`). While the plugin's list of rights (`PluginInfo.permissions`) says otherwise, as it may for a moment around an
  update, the page hears nothing. What the page says of itself counts for nothing. Without the right the window says nothing at all.
- **Only of the page's own project.** Anything else is `null`, and so it is in the settings, where no tab is on show.
- **Never in a guest's window.**
- **The right's words say it**: "See your terminals' names and which one is in front, and bring one to the front". An approval is
  kept by the right and not by its words, so no installed plugin asks again.

## Alternatives
- *Through the backend, as an event of the daemon's.* The daemon would have to follow what every window shows, to say it back to
  that same window.
- *A right of its own.* One more line to approve, for less than the names of all terminals, which `terminals.read` gives already.
- *A list of all the terminals on show.* The mark is for one: the person's.

## Consequences
The page module comes from the daemon and the window may be older, until it is loaded again. A new module in an older window
never calls the handler, just as without the right, so a page draws no mark until it is called. An older module in a newer window
lets the message pass, and has no `onShownTab`: a page asks `typeof view.onShownTab === 'function'` first.
