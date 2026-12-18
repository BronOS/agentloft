---
worth: later
where: the team feature agentloft takes over from cc-cockpit (its wait for messages held for the lead)
added: 2026-12-18
---
# a lead's wait for held messages cannot tell that the other waiter is stale

In cc-cockpit's team runs the lead waits for held messages with `team-wait`, which allows one waiter at a time and
answers "already waiting" (exit 3) when another holds it. In Step 3.3's run it answered so all session: a waiter from
some other shell held it, and the lead relied on the hook's "N messages waiting" instead. agentloft is to replace
cc-cockpit, so its own team feature should not repeat this.

To do, when agentloft's team feature is built: a waiter records its pid and start time; a new waiter takes over when
that process is gone or older than the lead's session, and says which waiter it replaced.
