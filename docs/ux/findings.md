# v1 UX findings

Research questions: what did Oleg correct, complain about or praise in v1's UI; what did he ask for that never came;
where did he get lost; what did he use most?

**Strength:** *strong* = two or more sources or occasions; *lead* = one. **Sources:** brief = shared/brief.md (12-15);
fb = cc-cockpit docs/feedback/20261104-real-work.md; t MM-DD = his own message in a session transcript; other names
are files or memory notes. Transcripts: this machine only, 11-19 to 12-15; earlier weeks rest on docs, the work Mac is not covered.

## Three that matter most
1. **Plugins and settings.** Unusable after one redesign, and installing hides the plugin. Every plugin passes here.
2. **The app is silent about why something is not happening** (my synthesis of several findings). Off after install, messages held, a button that does
   nothing, a browser view with no buttons, "how to check it works?" One principle: every off, held, blocked or
   refused state shows where he is, with the reason and a way out.
3. **Project-first navigation that holds 20 tabs, status readable by shape.** The screen he is always on.

## Settings and marketplace
- FIX, strong: settings unfindable, twice. fb: "not organized... this is mess". A redesign shipped (design-next #12:
  General, Appearance, Keybindings, Plugins with a per-card gear for global values, This Project with "Use global" or
  override per field). brief: still "unusable, un-organized, very hard to find anything". Don't redraw it.
- FIX, strong: global vs project values "unusable" (brief; fb asked for exactly two places). His idea: left menu,
  separator, a page per installed plugin with settings. Some plugins are global by nature, some differ per project.
- FIX, strong: after install a plugin is off in this project: "AAAA i forget to enable it... this happens with me all
  the time" (brief).
- FIX, strong: marketplace "impossible to navigate or find a plugin; installed and not installed are not separated"
  (brief). v1 already had one merged list with search and Installed/Available/Updates filters, as fb asked. Not enough.
- FIX, strong: plugin setup has no clear next step or "it works" check. A panel message pointing to Settings and its
  gear still read as "no way to install it" (t 12-04): put the button where the message is (not a settings form, which
  fb bars from panels). "how to chekc is it works?" (t 12-11).
- KEEP, strong: plugin behaviour is a choice with a default, often per project (t 11-19, 11-30, 12-04, 12-13).
- FIX, lead: standard controls, same spacing everywhere (brief).
- KEEP, lead: preview images, Update all, a Keybindings page (asked in fb, shipped).

## Main window
- KEEP, strong: tabs and tab groups, "extrimally useful" (brief); "this will save tons of space" (design-tab-groups.md).
  He also wants a whole team in view at once (t 11-19): keep splits too.
- FIX, strong: the top-left strip (project, its tabs, other projects) takes all the space at ~20 tabs. Wanted: open
  projects only, each with a dropdown of its tabs (brief; design-tab-groups.md §1).
- FIX, strong: status by shape, not only colour; near shades are hard for him to tell apart (backlog
  status-dot-shapes; design-tab-groups.md §3): ● waiting, ◌ working, ▲ needs permission, ○ idle. Never built.
- MISSING, strong: he loses track of where past work lives: "help me to restore session where we discussed [a topic]"
  (t 12-02); "did we worked with you on speak plugin on this machine?" (t 12-03); "don't remember where did i worked
  last time" (t 12-15). Not in the brief's goals: lead's call.
- KEEP, lead: a collapsed group alerts only for "needs permission", not waiting (design-tab-groups.md).
- KEEP, lead: a window per project (brief); a colour per project (features.md).
- FIX, lead: left panel full height, bottom panel starts to its right (brief).
- FIX, lead: drop the money counter (brief).

## + menu and agents
- KEEP, lead: a + with a configurable list (brief). v1: Claude, Shell, app-wide and per-project commands, as tab or
  overlay.
- MISSING, strong: not Claude only: Codex, OpenRouter, local models (brief); "the central in foundation is not a
  claude, it's a terminal" (t 12-15).
- KEEP, lead: his own "new session" action switches to it; not switching "is confusing" (fb). Plugin or agent opens
  still take no focus (v1-invariants §9).

## Terminal chrome
- KEEP, strong: a button over the terminal opening the latest reply: select, note, send back (brief; t 12-07, used
  repeatedly after). He asked for bottom-right, shown only while the mouse is over the terminal, plugins choosing the
  corner (also top-right), and no two-button cap: "why there is a limitation" (t 12-07). Hover-only needs a keyboard
  path too.
- FIX, strong: held or stalled agents with no visible way out: "we don't have any way to unlock him" (t 11-19); "might
  he unstuck tabs by hand 4 times in one team run (run 001 retro). He did not know the unlock existed: "i even didn't
  know about this feature" (t 11-19).
- KEEP, lead: send to agent works with no note typed (fb).

## Overlays
- MISSING, lead (explicit ask): quick terminal that keeps running when hidden and ends on Ctrl+D (brief). v1's
  Terminal panel (Ctrl+`) keeps running but is a zone panel; its "Overlay" commands close on exit, not restored.
  **Hazard:** Cmd+` is macOS window cycling (features.md, why v1 used Ctrl+`), and there is a window per project.
- KEEP, strong: rich content goes in a roomy overlay, not a narrow panel (t 12-13); plugins add its buttons (fb).
- KEEP, lead: open at once with a loader (fb).
- FIX, lead (chrome pattern): a window with four layers of chrome and a side column always open was "not possible to
  use"; one column with a drawer that pushes content was "MUCH better" (design-mail-window.md).
- FIX, lead: at phone width the overlay header pushes ✕ off screen (backlog).

## Browser
- KEEP, strong: it is where he reviews mock-ups and pages (memory ui-choices-as-mockups; runs 004, 005).
- FIX, strong: it fails on some content: it refuses dot-folders and /tmp, and did not play linked audio (memory
  ui-choices-as-mockups, speak-libra-voice; backlog preview-no-audio-video-types). A refusal should say why.

## Guests, devices, sign-in, remote
- Sign-in: no evidence found.
- FIX, strong: a view that can't act shows a dead end: "empty overlay... Open on desktop" (t 11-20); a paused room
  with "no any buttons" and no reason (backlog room-paused-hint).
- KEEP, strong (his picks, t 11-19): sharing is per project, all tabs or chosen ones; plugins hidden unless allowed
  ("i don't want that guest will see my emails"); one-use expiring invite, live guest list, presence.
- KEEP, lead: connect from the app, not only a browser (t 11-20); "keep sessions alive" on close configurable
  (t 12-15); keep the computer awake while agents work, configurable, on by default (t 11-19).

## Working patterns
- About 20 tabs, several projects, a window each (brief); teams of up to 5 members beside the lead (t 11-19). He talks
  to the lead tab, not the members (t 11-30).
- Devices: a Mac, a second work Mac, a Linux server, browser views.
- Daily: chat, then email, then Jira (fb); Inbox read/unread every day (t 12-15).
- Installs and updates through the marketplace after each release (memory plugin-testing-by-release; t 11-29, 12-04).
- Dictates (hold space), often in Russian; types English (memory oleg-languages; t 11-20). Nothing may eat hold-space.
- **Keyboard:** this corpus cannot show key use. Seen: he asked for Cmd+` (brief) and a keybindings page (fb); in the
  mail window "not sure i need keyboard navigation" (design-mail-window.md); v1 has Ctrl+Tab, Cmd+1-9 and rebindable
  chords. My recommendation: keyboard-reachable everywhere, but nothing may depend on knowing a chord.
- Judges UI from clickable mock-ups, one per option, with a recommendation (memory ui-choices-as-mockups; t 11-29,
  11-30, 12-07).
