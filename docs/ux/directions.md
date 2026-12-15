# Style directions

Three pages show one window with the same made-up data. The strip on top (not the app) switches direction and
System/Light/Dark. Start at `index.html`.

## Fixed in all three

- Open projects only, each with a dropdown of its tabs; a ▲ marks one where an agent needs you.
- The left panel runs full height; the bottom panel starts to its right and runs under the right panel.
- An agent-neutral + menu: Claude Code, Codex, OpenRouter, a local model, each with its model; Shell; your
  commands; "Edit this menu…". No money counter.
- Statuses are the foundation's six, each with its own shape (▲ needs you, as in v1's backlog).
- Text tokens pass WCAG AA (4.5:1) on every surface token, both modes (v1's weakest: 3.9:1 on dark menus).

## A · Hearth: close to cc-cockpit

v1's warm greys, terracotta accent, segmented tab track and icon strips. Projects are title-bar pills with ▾. A tab
group is one tab showing its most urgent status and its size; "20 ▾" lists every tab.

- For: nothing to relearn; the look Oleg likes.
- Against: at 20 tabs about six are visible, the rest sit behind "20 ▾". The accent is Claude's brand colour.

## B · Graphite: less chrome

Cool greys, a periwinkle accent tied to no agent, thinner bars. No icon strips: panel views are header tabs, panel
toggles sit in the title bar. A tab group is a coloured chip followed by its members. Each split pane has a thin
header (status, agent, model) holding plugin buttons like "Latest".

- For: about 80 px more terminal width; each pane says what it is.
- Against: the furthest from v1's feel; the tab strip still scrolls at 20 tabs.

## C · Rail: built for 20 tabs

Projects are a rail of avatars; click one for its tabs. Tabs are a vertical list atop the left panel, groups and
splits as folders, full names, status and model per row. No tab bar, no title-bar row. Ink and sage, or Hearth.

- For: all 20 tabs readable at a glance, and which one needs you; groups get easier, not harder.
- Against: the list takes 268 px (⌘B hides it; ⌘⇧A searches tabs). Left-panel views (Files, Search, Git) get
  only the lower part. The rail shows initials; names are in the tooltip and dropdown.

## My pick

**C's layout in A's colours** (`c-rail.html?skin=hearth`). A already does what Oleg asked (projects only, tabs
behind a dropdown). C goes beyond it: tabs and groups, which he called extremely useful, stay readable at 20 without
scrolling or hiding. Hearth keeps the look he likes, as one theme among others.

For the lead: the list draws the daemon's tab order and group tree (§3), so no decision changes; but it is shell
chrome fixed in the left zone, not a plugin view.

## Contrast (fg / muted / subtle on the window background)

| | Light | Dark | Weakest pair |
|---|---|---|---|
| A | 14.3 / 6.8 / 5.3 | 14.3 / 7.0 / 6.2 | subtle on surface-3, 4.6 |
| B | 15.9 / 6.9 / 5.4 | 14.9 / 7.6 / 6.3 | subtle on surface-3, 4.8 |
| C | 15.1 / 6.9 / 5.2 | 14.1 / 7.5 / 6.2 | subtle on title bar, 4.6 |

On the accent 4.8–8.8; terminal dim 5.1–5.3; status marks and accent ≥ 3:1. Hovered menu rows lift hint text a
step; C's light avatar initials are darkened (≥ 6.4).
