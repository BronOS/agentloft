# Style directions

Three pages show the same main window with the same made-up data: four open projects, 20 tabs in the current one, a tab
group, a split, three panels and the + menu open. The strip at the top of each page switches between the directions
and between System, Light and Dark. It is not part of the app. Open `directions/a-hearth.html` in a browser.

## What all three fix

- **Projects:** the bar lists only the open projects. Each opens a dropdown of its tabs, with groups and splits
  nested. A diamond marks a project where an agent needs you. Tabs no longer take over the bar.
- **Panels:** the left panel runs the full height. The bottom panel starts to its right and runs under the right
  panel.
- **The + menu works for any agent.** Agents come first, each showing its model (Claude Code, Codex, OpenRouter, a
  local model), then "Agent and model…". After them come Shell, your own commands, and "Edit this menu…".
- No money counter.
- **Status** uses the foundation's set (busy, waiting, needs-you, exited, starting, unknown). Each status has its own
  shape as well as its colour, so it reads without colour.
- **Contrast:** every text step passes WCAG AA (4.5:1) on every surface, in both modes. v1 fails in two places: the
  weakest text on menus is 3.9:1 in dark, and on the title bar it is 4.2:1 in light.

## A · Hearth (close to cc-cockpit)

v1's warm greys, terracotta accent, segmented tab track and icon strips, kept as they are. Projects are pills in the
title bar, each with ▾. A tab group is one tab showing its most urgent status and its size. "20 ▾" lists every tab.

- For: nothing to relearn, and it is the look Oleg already likes.
- Against: with 20 tabs only about six are visible, and the rest sit behind "20 ▾". The accent is the colour of
  Claude's brand.

## B · Graphite (less chrome)

Cool neutral greys with a periwinkle accent that belongs to no agent. The bars are thinner. There are no icon
strips: each panel's views are tabs in its header, and the panel toggles sit in the title bar. A tab group is a
coloured chip followed by its members, with a band of the same colour, in the style of Chrome's tab groups. Every
pane in a split has a thin header (status, agent, model), and plugin buttons such as "Latest" live there instead of
hovering over the terminal.

- For: about 80 px wider and 8 px taller for terminals. You can always tell which pane is which.
- Against: it is the furthest from v1's feel. The tab strip still scrolls at 20 tabs.

## C · Rail (built for 20 tabs)

The open projects become a rail of avatars on the far left; click one to see its tabs. The tabs become a vertical list
at the top of the left panel. Groups and splits are folders, every name shows in full, and each row shows its status
and model. There is no tab bar and no title-bar row, so the terminals get the height back. The work areas are cards.
The default colours are ink and sage, and a switch shows the same page in Hearth colours.

- For: 20 tabs are all readable at a glance, and so is which agent needs you. Groups become easier to use, not
  harder.
- Against: the tab list takes 268 px of width; ⌘B hides it, and ⌘⇧A still searches the tabs. Plugin views in the
  left panel (such as Files) stack under the tab list.

## My pick

**C's layout in A's colours** (`c-rail.html?skin=hearth`, or the "Hearth colours" switch). The brief's two biggest
complaints are tabs eating the bar at 20 tabs and groups being hard to follow. Only the vertical list solves both
without hiding tabs. The Hearth palette keeps the look Oleg likes, and it becomes a theme like any other.

**Raise with the lead (layout fit):** the tab list draws the daemon's tab order and group tree (foundations §3), so
no decision changes. But "the tab list sits at the top of the left zone" is shell chrome, not a plugin view. Step
3.2 should treat it as a fixed part of the left zone.

## Contrast (WCAG ratio, body text = fg / muted / subtle on the window background)

| | Light | Dark | Weakest pair |
|---|---|---|---|
| A | 14.3 / 6.8 / 5.3 | 14.3 / 7.0 / 6.2 | subtle on surface-3, 4.6 |
| B | 15.9 / 6.9 / 5.4 | 14.9 / 7.6 / 6.3 | subtle on surface-3, 4.8 |
| C | 15.1 / 6.9 / 5.2 | 14.1 / 7.5 / 6.2 | subtle on title bar, 4.6 |

Text on the accent is 4.8 to 8.8, and terminal dim text is 5.1 to 5.3. Status marks and the accent are at least 3:1
against the background.
