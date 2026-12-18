---
worth: yes
where: client/src/plugins/frameFocus.ts
added: 2026-12-18
---
# assistive technology that moves the focus into a plugin page is taken for the page grabbing it

A plugin page that takes the keyboard without the person's click gets it taken back, and the second time the page
is paused (ADR 0032). The window tells a person's move from a page's by what it can see: a pointer over the frame,
a Tab, or its own command. A screen reader's focus mode, voice control or switch access can put the focus inside a
frame with none of those, so the window reads it as a grab: the first is undone, the second pauses the page.

The owner accepted this cost for Step 3.3 to close the key leak. Reaching a page by Tab and by the panel commands
works. To do: test with VoiceOver and Orca what the window sees when they enter a frame, and find a signal that is
the person's and that a page cannot fake (the desktop app can read input events itself, as it does the mouse).
