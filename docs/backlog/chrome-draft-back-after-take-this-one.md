---
worth: yes
where: client/e2e/files-typing.spec.ts, client/src/files/
added: 2026-12-29
---
# in full Chrome a draft the person gave up is back after a reload

"a window that goes: its text is on the disk, or the next window offers it" (`client/e2e/files-typing.spec.ts`) passes in Playwright's
headless shell and WebKit and fails in full Chromium (`channel: 'chromium'`, 160), in both runs of it. After "Text you typed here
was not saved" the person presses Compare and "Take this one", the field shows the file as it is on the disk, and after a reload it shows
the given up draft again. The cause was not looked for. What differs there is that a plugin's frame runs in a process of its own.

Found while the presses in a plugin's page were fixed (ADR 0067); it is not in that code. To see it, add the spec to the project
`isolated` in `client/playwright.config.ts`.
