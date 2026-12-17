# A docked entry that is never placed stays in the client's map

`client/src/main/Overlays.tsx`, `state.docking`: an entry opened by its key waits for the layout that places its
terminal. If that never comes (the program ends before the layout carries it), the entry stays for the page's life.
A few bytes, harmless. Fix: drop entries whose terminals are gone from the tabs. Found in Step 3.2's Verify (round 2).
