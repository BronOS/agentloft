# Alt+] in a terminal hides the keys after it from the draft

Where Alt sends Esc, Alt+] and Alt+Shift+P arrive as `ESC ]` and `ESC P`, which also begin a terminal's reply. `Keys::feed`
(`daemon/src/agents/gate.rs`) keeps them as an unfinished reply and reads up to 4096 bytes of what follows into it. The program gets
every key, but the draft bit does not see them, so a text for the agent may be typed into a half-written prompt.

Found by the review of ADR 0069 (2026-12-29), which counts such a press as typing. The draft is as it was. A way: a chunk that is
exactly these two bytes is a key, after a check that no client cuts a reply just there.
