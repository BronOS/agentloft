---
worth: later
where: client/src/plugins/frameFocus.ts
added: 2026-12-29
---
# a tap in a plugin's page after a mouse press in the window pauses the page in WebKit

In WebKit, a mouse press in the window and then finger taps in a plugin's page: the second tap is taken for a page that grabs the
keyboard, and the page is paused (ADRs 0032, 0067). An iPad with a trackpad could meet this. Seen only with Playwright's touch in its
WebKit; the cause is from reading the code. What would settle it: a try on a real iPad with a trackpad or a mouse.
