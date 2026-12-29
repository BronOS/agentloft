---
worth: later
where: backend/http.js of the Gmail plugin (its own repository, agentloft-gmail)
added: 2026-12-28
---
# Google wants AI tools to read Workspace data through its own MCP servers from 2027-02-01

Google's terms for AI tools (<https://workspace.google.com/terms/ai-tools>, last changed 2026-12-21) say that a tool which
is, or is driven by, an AI agent, an "AI harness" or a model, or which systematically fetches a person's data for a model
to index or query, must use a Google MCP server.
<https://developers.google.com/workspace/guides/quota-usage-tiers> gives 2027-02-01 as the start, `gwscli` as the other way,
and says such tools on the REST API stay at the standard quota. The one exception found is for internal use, certified by
the organisation's administrator. An own OAuth client or personal use is not named as an exception.

Decided by the owner on 2026-12-28: this does not change the design. The Gmail plugin fetches mail for the app's own needs,
to be read in Inbox, with no model involved and the same with Secretary off. Secretary only works on what is already on his
computer, and what he does with that data there is his own matter. Google Chat and Calendar follow the same design.

What is left are the two places where a model causes a call to Google: Secretary marking mail read by itself (not in Test
mode), and an agent running `aloft gmail` when that asks Gmail and not the kept list. Look at the terms again when those are
planned. `backend/http.js` is the plugin's only way out, so another road would be changed behind it.
