# 0023. A desktop window widens only after a system dialog; a stop keeps the layout; an agent is its tab

Status: accepted (2026-12-17, Step 3.2). Takes ADR 0021's second option (a confirmation before widening) for the
desktop app's own windows; 0021 stays open for the rest. Supersedes one line of ADR 0006: "the next launch starts
fresh" after a stop.

## Context
The Electron app (ADR 0022) shows the daemon's own web client. Its windows have no credential of their own: the app's
main process holds the one connection over the local socket (the local shell, which may widen), and each window signs
in with a one-time ticket from it (`access.windowTicket`) as this device, the trusted one. The page is a web page:
whatever runs in it (a bug, an XSS through a program's output or a plugin later) could call `access.pairLink` or
`access.invite` with the trusted device's rights. Foundations §2 gives widening to the trusted device only; nothing
stood between a script in the window and that right.

ADR 0006 said that after "Stop agentloft and all sessions" (or "When the app quits": stop all sessions) the next launch
starts fresh. A daemon restart, a crash or an update already restores projects, tabs, splits and panels. Two ways of
coming back confused the shape review: the same layout after a crash, an empty window after a chosen stop.

Overlays and frames opened by an agent (`aloft overlay`) are counted and owned per agent. "Run again" starts a new run
in the same tab with a new token; the question was whether the overlays the old run opened still belong to the agent.

## Decision
- **Widening from a desktop window needs a system dialog.** A window signed in by a ticket may call
  `access.pairLink` or `access.invite` only with a one-time approval. The page asks the app's main process
  (`confirmWiden` on the bridge); main shows the system's own dialog, worded from main's own model (the project's name
  and its tabs' titles, never the page's text), with "Don't Allow" as the default. Only after Allow does main ask the
  daemon for an approval (`access.approve`, local socket only), for exactly what the dialog said: pairing, or an invite
  to that project, those tabs, that expiry. The approval is spent by one call that matches it; a call without one, with
  a spent one or with one for something else is refused as the grant refuses. Every tab an invite covers is named in
  the dialog, so an invite for more tabs than it can list (eight), or for a tab main does not know, is not asked about
  and does not happen. (D2.)
- **A stop keeps the layout.** After "Stop agentloft and all sessions" the next start restores as after any restart:
  projects, tabs, splits and panels come back, shells start fresh, commands come back stopped with Run again. While
  stopped, nothing runs. The stop itself ends the daemon as SIGTERM does. (D3.)
- **An agent is its tab, not one run of it.** The overlays an agent opened stay its own across Run again and count
  against the same caps (agents together fill at most six of a project's eight overlays). An ended run can no longer
  act: its token signs nobody in and its connections are closed. (D34.)

## Alternatives
- **No dialog; trust the window** (not chosen): the window is the trusted device, so a script in it would widen with no
  person involved.
- **A dialog drawn by the page** (not chosen): a script in the page could draw or answer it.
- **Stop means start fresh** (ADR 0006's line, not chosen): a second way of coming back, and the person loses the
  layout they built for no gain; what a stop promises is that nothing runs, which a restored layout with fresh shells
  and stopped commands keeps.
- **An agent's rights per run** (not chosen): Run again would orphan the overlays it opened, with no one allowed to
  close them but the person.

## Consequences
- The daemon tells a ticket's connection apart from the local shell's (`router.rs`); every widening method needs an
  approval from a window, and a router test fails for a new one whose handler forgets it.
- Browsers and other owner devices are unchanged: ADR 0021 still applies to them, until Step 3.6.
- The dialog's words come from main's model of projects and tabs, so main keeps that model current.
- Foundations §1 (lifecycle) says a stop keeps the layout; §2 (agents) says an agent is its terminal.
- After a stop the desktop app closes its windows; a browser shows "agentloft is stopped" and reconnects when the
  daemon is back.
