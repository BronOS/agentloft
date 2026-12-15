# Style directions

Three pages show one main window with the same made-up data: four projects, 20 tabs, a tab group, a split, three
panels, the + menu open. The strip on top (not part of the app) switches direction and System/Light/Dark. Start at
`index.html`.

## Fixed in all three

- The bar lists open projects only; each opens a dropdown of its tabs (groups and splits nested). A diamond marks a
  project where an agent needs you.
- The left panel runs full height; the bottom panel starts to its right and runs under the right panel.
- The + menu is agent-neutral: Claude Code, Codex, OpenRouter, a local model, each with its model, then "Agent and
  model…", Shell, your commands, "Edit this menu…". No money counter.
- Statuses are the foundation's six, each with its own shape as well as colour.
- Every text step passes WCAG AA (4.5:1) on every surface in both modes. v1 fails in two places: its weakest text
  on menus is 3.9:1 in dark, and on the title bar 4.2:1 in light.

## A · Hearth: close to cc-cockpit

v1's warm greys, terracotta accent, segmented tab track and icon strips. Projects are title-bar pills with ▾. A tab
group is one tab showing its most urgent status and its size; "20 ▾" lists every tab.

- For: nothing to relearn; the look Oleg likes.
- Against: at 20 tabs about six are visible, the rest sit behind "20 ▾". The accent is Claude's brand colour.

## B · Graphite: less chrome

Cool greys, a periwinkle accent that belongs to no agent, thinner bars. No icon strips: panel views are tabs in the
panel header, and the panel toggles sit in the title bar. A tab group is a coloured chip followed by its members
(Chrome style). Every pane in a split has a thin header (status, agent, model) that holds plugin buttons like
"Latest".

- For: about 80 px more width for terminals; you always know which pane is which.
- Against: the furthest from v1's feel; the tab strip still scrolls at 20 tabs.

## C · Rail: built for 20 tabs

Open projects are a rail of avatars on the far left; click one for its tabs. Tabs are a vertical list at the top of
the left panel, with groups and splits as folders, full names, status and model on every row. No tab bar and no
title-bar row. Work areas are cards. Ink and sage by default, with a switch to Hearth colours.

- For: all 20 tabs readable at a glance, and which one needs you; groups get easier, not harder.
- Against: the list takes 268 px (⌘B hides it; ⌘⇧A still searches tabs). Left-panel plugin views such as Files
  stack below the list.

## My pick

**C's layout in A's colours** (`c-rail.html?skin=hearth`). The brief's biggest complaints are tabs eating the bar at
20 tabs and groups that are hard to follow; only the vertical list solves both without hiding tabs. Hearth keeps the
look Oleg likes, and becomes one theme among others.

For the lead: the list draws the daemon's tab order and group tree (foundations §3), so no decision changes. But a
tab list fixed at the top of the left zone is shell chrome, not a plugin view; Step 3.2 should know that.

## Contrast (fg / muted / subtle on the window background)

| | Light | Dark | Weakest pair |
|---|---|---|---|
| A | 14.3 / 6.8 / 5.3 | 14.3 / 7.0 / 6.2 | subtle on surface-3, 4.6 |
| B | 15.9 / 6.9 / 5.4 | 14.9 / 7.6 / 6.3 | subtle on surface-3, 4.8 |
| C | 15.1 / 6.9 / 5.2 | 14.1 / 7.5 / 6.2 | subtle on title bar, 4.6 |

Text on the accent: 4.8 to 8.8. Terminal dim text: 5.1 to 5.3. Status marks and the accent: at least 3:1.
