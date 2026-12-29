---
worth: later
where: client/src/plugins/frameFocus.ts
added: 2026-12-18
---
# a pointer left on a plugin frame lets that page take the focus once

In Safari and Firefox, with a mouse (elsewhere ADR 0067 holds), the window cannot see a press inside a plugin's frame, only that the pointer is over it, so focus entering a frame
under the pointer counts as the person's click (ADR 0032). Typing in the window marks the pointer as resting, and
from then a grab is undone. Between the pointer arriving and the person's next key there is nothing to tell the
two apart: a page under a resting pointer can take the focus once, and it stands as a click would. Grabs after
the person has typed are undone and counted as before.

In a browser this is the limit of what a page's parent can see. The desktop app reads the mouse itself and could
close it there (it already asks the main process where the last press fell). What would settle it: whether the one
grab matters in use, since the keys go to the page only until the person looks at the window.
