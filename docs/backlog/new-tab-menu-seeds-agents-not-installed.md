---
worth: yes
added: 2026-12-16
---
# the New tab menu seeds claude and codex whether or not they are installed

A new install's New tab menu has Shell, `claude` and `codex` as plain commands. Nothing checks they exist: on a Mac
without them the entry fails with "not found" (no tab is left). Oleg, at the Step 3.1 try-out, asked how agentloft
knows what is installed and what about a local agent, OpenRouter or pi; his decision: "let's leave it on step 3.4".
In Step 3.4 the agent adapters detect their tools (at each daemon start, so a later install appears) and the menu
offers what is found; a command added by hand keeps working.
