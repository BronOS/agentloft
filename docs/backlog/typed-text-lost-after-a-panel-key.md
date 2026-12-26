---
worth: yes
where: client/e2e/entries.spec.ts:94
added: 2026-12-25
---
# what is typed right after a panel entry's key can be lost

On GitHub's Linux, "a left panel entry's key shows its program there, with the keys" fails: the program shows and has
the keys, but the text typed at once after the key never reaches it. Run 51877100480, 30 times each: 10 failed on `main`
as released in 0.2.0, 1 on the branch merged after it. On the Mac 2 of 2 passed. The test types at a machine's speed;
whether a person can meet it is not known.
