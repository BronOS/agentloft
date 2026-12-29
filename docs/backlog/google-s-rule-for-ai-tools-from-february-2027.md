---
worth: later
where: bundled/agentloft.gmail/backend/http.js
added: 2026-12-28
---
# Google wants AI tools to read Workspace data through its own MCP servers from 2027-02-01

Google's terms for AI tools (<https://workspace.google.com/terms/ai-tools>, last changed 2026-12-21) say that a tool which
is, or is driven by, an AI agent, an "AI harness" or a model, or which systematically fetches a person's data for a model
to index or query, must use a Google MCP server.
<https://developers.google.com/workspace/guides/quota-usage-tiers> gives 2027-02-01 as the start, `gwscli` as the other way,
and says such tools on the REST API stay at the standard quota. The one exception found is for internal use, certified by
the organisation's administrator. An own OAuth client or personal use is not named as an exception.

`agentloft.gmail` uses the REST API. As worded, Gmail with Inbox alone seems outside the rule: no model is involved.
Secretary (a model sorts the mail), `aloft gmail` run by an agent, and perhaps "Discuss with Claude" may be inside it. This
is a reading of the text, not legal advice. Google Chat and Calendar come under the same terms.

What settles it: the owner's decision before Secretary is planned, and whether Google's Gmail MCP server can do what the
feed needs (what changed since the last look, marking a thread read; it is said to allow 5,000 requests a day per project).
`backend/http.js` is the plugin's only way out, so another road would be changed behind it.
