---
worth: later
where: the tab row (role=tablist) in client/, and the axe check that excepts it in client/e2e/
added: 2026-12-17
---
# the tab row's buttons sit inside its tablist

A group's or split's ▾ and each tab's ✕ are buttons inside the element with `role="tablist"`. ARIA lets a tablist own
only tabs, so axe reports `aria-required-children` there, and the axe check carries an exception for the tab row. A
screen reader may announce the row oddly or count the buttons as tabs.

A fix moves the buttons out of the tablist's accessibility tree while keeping them beside their tab on screen, for
example with `aria-owns` on the tablist listing only the tabs, and the buttons still in the page's tree. Then drop the
exception. The goal specs find ▾ as a `button` by its name (`/tabs in the group|panes in the split/`), not by where it
sits, so the buttons must stay visible to assistive tech, by that name.
