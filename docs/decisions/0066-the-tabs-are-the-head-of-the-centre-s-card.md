# 0066. The tabs are the head of the centre's card

Status: accepted (2026-12-28; Oleg approved the mock-up, `docs/ux/screens/tabs-centre.html`, B). Replaces the second row of
the bar (`docs/ux/screens/titlebar.html`) and, in ADR 0054, what a panel over the agent covers.

## Context
The bar had two rows across the window: the title row, and the tabs under it. So the tabs began above the left panel and its
strip, as if they switched the whole window. They switch the centre only. Oleg: "The top bar with tabs starts on top of
left panel instead of be a part of the central zone."

## Decision
- **The row of tabs is the head of the centre's card**, as each thing in a panel has a head. The bar is the title row alone,
  still across the window, and in the desktop app on macOS still what drags it; the tabs never do.
- **The centre, the side panels and their strips all start right under the title row.** What a tab shows stays where it was,
  to the pixel, and the side panels are 36 px taller.
- **One height for a card's head, 36 px**: the tabs' (as before) and a panel's (34 px before), so their lines meet. A tab needs
  it for its 28 px and its focus ring.
- **Two heads under each other are two levels.** The card's head has the panels' ground. The bar of what the tab shows (a
  file's, a view's, a page's controls) has the terminal's ground, as a split's pane has.
- **A panel over the agent starts under the tabs**, so they and the panel's own icon stay in reach. Picking a tab leaves the
  panel where it is, as before; a click under the tabs puts it away.
- **The agent's least height is its own**, without the tabs over it: the setting means what it meant, and the same windows have
  room for the bottom panel as before.
- **On a phone nothing changes**: the tabs are a row of the bar, over the card, and a panel covers the whole card.
- **A page has the card's round corners** where it lies in them. It is drawn over the card, which does not cut it.

## Alternatives
- **The tabs over the centre's card, as wide as it, on the window's ground** (A in the mock-up; not chosen): the side panels start
  higher than the card beside them.
- **34 px for all heads** (not chosen): the focus ring of a tab is cut, for 2 px.
- **On a phone too** (not chosen): the card is the whole window there, and nothing is beside it to line up with.

## Consequences
- Client only. The tabs come before what they show in the page, as they did, so the focus and a screen reader go the same way;
  they are now inside the `main` landmark, no longer in the banner.
- The row is as wide as the centre: with both side panels open it scrolls sooner. + and the count of all tabs stay at its end.
