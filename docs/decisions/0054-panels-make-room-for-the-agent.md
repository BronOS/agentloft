# 0054. Panels make room for the agent

Status: accepted (2026-12-25; Oleg approved the mock-up, `docs/ux/screens/panels-room.html`). Builds on ADR 0053.
The panel over the agent starts under its tabs since ADR 0066, and on a phone a tab picked puts it away.

## Context
The agent is the central place to work, and the panels are around it. In a small window they leave it too few columns.
cc-cockpit hides its side panels by itself when the terminal gets narrow; a panel shown again there takes the room from
the terminal, whose text rewraps. agentloft will also be used in a phone's browser.

## Decision
- **The centre has a minimum size**, 720 px wide and 300 px high, both a setting of the client (ADR 0048), with a switch
  that turns it off. When what is shown would leave the centre less, a panel makes room: only its strip stays. The right
  panel goes first, then the left, by width; the bottom one by height. When there is room again it is back as it was.
- **It is worked out from the sizes alone**, never kept in the layout, and nothing ends or closes. What the person hid
  stays hidden.
- **With no room, a panel opens over the agent**, beside its strip, by its icon, its button at the top right or its key.
  The centre keeps its size, so its terminal is not resized. A click on the centre, Esc or the icon puts it away. One
  panel at a time is over the agent.
- **A pin in that panel's first header keeps it beside the agent** whatever the room, for this window, until unpinned.
- **A panel that is not pinned is dragged wider only until the centre is at its minimum.**
- **Under 600 px wide (a phone)** nothing fits beside: the centre has the window, the strips are one row of icons under
  it, and a panel covers the centre, one thing at a time, with no pin. What a wide window shows is not changed by it.
- An agent's quiet page or room never opens a panel over the centre: its icon is marked new, as ADR 0053 has it.

## Consequences
- Client only: no protocol or daemon change. It replaces the rows of panels that ADR 0053's build has at 760 px.
- Esc belongs to the terminal while it has the keys: it puts a panel away only when the keys are in that panel.
- A phone still needs its own design: typing, the on-screen keyboard and touch.
