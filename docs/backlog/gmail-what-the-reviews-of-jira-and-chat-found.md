---
worth: later
added: 2026-12-30
---
# Gmail: an open tab is known by the thread's id alone

`agentloft-gmail`, `backend/mails.js`: a tab with a mail is known by the thread, not by the account too, as in Jira. After a change of the
account an old tab could only meet a thread of the same id in the other one, which is most unlikely. A new key would lose the notes on every
open mail. To settle: whether the plugin gets more than one account; then the key needs it anyway.

The other findings of those reviews are fixed in v1.1.0. A link to another subdomain gets no warning on purpose: newsletters use them.
