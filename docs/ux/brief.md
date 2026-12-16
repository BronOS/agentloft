# Brief: agentloft UX (before Step 3)

Shaped with Oleg on 2026-12-15. Not a design: what and why, never how. Published as `shared/brief.md`.

## Problem
agentloft is the rewrite of cc-cockpit (v1). The foundation (`~/Projects/agentloft/docs/design/foundations.md`) says
what the daemon, permissions, layout model, terminals, agents and plugins are, but not how the app looks and feels. If
Step 3 builds its web client (3.1) and desktop layout (3.2) without a designed UX, the UI is built to guesses, and
v1's UX problems come back. Oleg wants it done properly this time, with everything learned in v1.

## Oleg's words on v1 (2026-12-15)

**Good, keep:**
- Tabs and tab groups: "extrimally useful".
- The + button with a choice of what kind of tab to start, which he can configure himself.
- The button on top of a terminal that opens an overlay with Claude's latest response (when Claude asks several
  questions at once), where he selects text and adds a note. It is a plugin, but the foundation gives the place for the
  button, and maybe the latest response (or the adapter provides it; not sure).
- A window per workspace/project.

**Bad, fix:**
- Hard-coded to Claude. He uses Codex from time to time, might use any model via OpenRouter, or local models ("i love
  to play with local models time to time").
- The money usage at the top right (a dollar amount for today): he is on a subscription and does not care about it.
- Top left shows the current project, then its open tabs, then other open projects. He usually has many tabs (5 now
  in cc-cockpit, about 20 in a working session), and they take the whole space. Wanted: list the open projects only,
  each with a dropdown of its open tabs.
- App settings: "unusable, un-organized, very hard to find anything".
  - Marketplace: impossible to navigate or find a plugin; installed and not installed are not separated.
  - After installing a plugin it is disabled for the current project, which is unexpected: "Im installing plugin
    closing setting - there is no plugin... AAAA i forget to enable it for this current project (this happens with me
    all the time)".
  - Global vs project plugin settings: unusable. His idea: a settings menu on the left, a separator, then every
    installed plugin with settings gets its own page. Open: how to separate project settings from global ones. Some
    plugins are global by nature (Jev); others differ per project (Gmail: work mail in one project, personal in
    another).
  - Settings controls must be standard: toggles everywhere if toggles, the same spacing everywhere.
- Files: a plugin or part of the foundation? To be discussed.
- Bottom panel layout is wrong: the left panel should take the whole height, and the bottom panel starts to its right
  (but the right panel does not take the whole height the same way).
- Overlay: he wants a quick terminal in an overlay (for example Cmd+`); closing the overlay keeps it running, Ctrl+D in
  the shell ends it. So anything can run there: a shell command, claude, codex, pi.

## Who it is for
Oleg first, in long working sessions with many projects and about 20 tabs. Then every agentloft user, and the people
they let in: guests in a browser, the owner's other devices. Plugin authors follow its patterns.

## Look (Oleg, 2026-12-15)
- He likes how cc-cockpit looks today, and lives with its themes: themes are supported from the start.
- Dark and light, following the system, is the standard theme; other themes install as plugins.
- Oleg: "im very bad in UI, if our UI/UX expert can suggest something i will be happe to see it". So cc-cockpit's look
  is a baseline he is happy with, not a limit: the designer proposes improvements and two or three directions, and he
  picks.

## Goals
Clickable mock-ups of every screen Step 3 builds (Oleg: "yes, that's the right scope"):
1. The main window: open projects listed, each with a dropdown of its tabs; tabs, tab groups and splits; left, right
   and bottom panels (left panel full height); a window per project.
2. Starting things: the configurable + menu; choosing an agent and a model (Claude, Codex, OpenRouter, local models),
   not Claude only.
3. Terminal chrome: buttons on top of a terminal that plugins place (like the latest-response overlay).
4. Overlays, with a quick terminal on Cmd+` that keeps running when hidden and ends on Ctrl+D.
5. Settings: one organized layout, a page per installed plugin, project vs global settings, standard controls
   everywhere.
6. Plugins: a marketplace that separates installed and available, and an install that works in the current project
   right away.
7. The less-used parts: the Browser, guests and devices, sign-in, connecting to another machine.

## Non-goals
- The plugins' own screens (Team, Inbox, the editor, Reviewer): Step 4, on these patterns.
- The money usage counter.
- Code: this run makes mock-ups and a design system, not the app.

## Constraints
- Every screen works in both clients: the Electron desktop app (macOS first, Linux; ADR 0022) and the web client (guests
  and other devices), built on the foundation's view/action primitives and hosts (zones, slots, tabs, overlays;
  foundations §3).
- Plugin views are sandboxed documents that use the daemon's component stylesheet and theme variables, so the design
  system is what plugins see: themes are those variables.
- The foundation's decisions stand (docs/decisions/); a UX need that changes one is raised as a proposal, not designed
  around silently.
- Keyboard first: everything reachable without the mouse.

## Open questions
- Files: plugin or foundation.
- Latest agent response for the overlay button: foundation, adapter, or plugin.
- Project vs global plugin settings.

## Done looks like
- A findings list from v1's history (Oleg's corrections, cc-cockpit's backlog, docs/v1-invariants.md, run retros):
  keep, fix, missing; Oleg reads it first.
- Clickable mock-ups in a browser of every screen in Goals, in dark and light, which Oleg clicks through and changes
  until he approves each area.
- A design system: theme variables, type, spacing, and the standard components (toggles, inputs, lists, menus,
  buttons, dialogs), each shown once, used by every mock-up.
- For each open question, a recommendation with its reason, decided by Oleg.
- Everything committed to the agentloft repo, so Step 3 runs build to it.
