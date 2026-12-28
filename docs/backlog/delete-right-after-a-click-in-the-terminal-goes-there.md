---
worth: later
where: client/e2e/panels.spec.ts:631
added: 2026-12-27
---
# a panel icon focused right after a click in the terminal can lose the keys to it

"A close answered late leaves the keys where the person has gone meanwhile" fails now and then in Chromium on the Mac: 4 of
40 at a476220d, 2 of 40 at 5e85b773. The page as it failed has the keys in the main terminal: the test clicked it, focused
the icon at once, and its Delete went to the terminal, so nothing closed. The test does this within a frame or two; what
settles the worth is whether a person's Tab or a slow computer can meet it. Look for what gives the terminal the keys a
second time after its click.
