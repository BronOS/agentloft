---
worth: yes
where: client/e2e/goals/24-send.spec.ts:160
added: 2026-12-25
---
# now and then a plugin is not told that its waiting text was dropped because the tab closed

On GitHub's Linux, goal 24 "a waiting text is dropped when …" fails at its last step: 10 s after `terminal.close` the
sender still has no outcome for its queued text. Run 51877100480, 16 times each: 2 failed on `main` as released in
0.2.0, 4 on the branch merged after it, which does not touch this. Once more in run 52199790724 (2026-12-27).
On the Mac it passed 38 of 38. "Every send settles
exactly once" is a rule, so this may be a real race between the tab's end and the gate, or the test plugin's `outcomes`
call not answering: find out which first.
