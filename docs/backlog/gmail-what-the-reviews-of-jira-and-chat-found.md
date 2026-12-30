---
worth: yes
added: 2026-12-30
---
# Gmail has some of what the reviews of Jira and Chat found

Found by reading `agentloft-gmail` at 60d1f97 for the defects fixed in its siblings; none was reproduced there.

- `backend/source.js:470`: with the store of secrets locked at the start, nothing tries again until something else wakes it.
- `backend/main.ts:122`, `backend/mails.js:189,345`: an open tab is known by the thread's id alone, not by the account too.
- `backend/hosts.js:92`, `backend/saying.js:59`: a link whose words name another subdomain, or `https` for `http`, gets no warning in one place.
- `backend/mails.js:126`, `backend/main.ts:169`: Mark read in an opened mail marks the whole conversation, also a mail not drawn yet. The
  contract allows it; Jira and Chat now mark only what was drawn.
- `backend/source.js:279`, `backend/readstate.js:56`: a mark of many mails makes the list anew for each.

The first is the one a person can meet: a restart with the keychain locked. The fixes are in `agentloft-jira` (4c6006e, 7472197).
