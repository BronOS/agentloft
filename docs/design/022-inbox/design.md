# Design: Inbox, its sources and Secretary

Status: approved by the owner on 2026-12-28, as are the screens: `docs/ux/screens/inbox.html`.

## What was asked

The owner needs mail, chat, Jira and the calendar in agentloft to use it for real work, and not as a copy of cc-cockpit's
plugins: he never used their own panels. His decisions (2026-12-28):

- A source (Gmail, Google Chat, Jira, Calendar) only produces a feed. Inbox is the one place to read it.
- Read only, but for **Mark read**, which the source itself does, at the source. Everyone uses that one action.
- Signing in is on the source's settings page. When a sign-in runs out, Inbox has the button too.
- The source draws an opened item, in an overlay or a tab: only it knows how.
- Secretary, which sorts by his own instructions with a model, is a plugin of its own.
- Every opened item can be discussed with an agent, in the same way as a file: notes, a comment on the whole, Send.

## Who does what

| Plugin | Does | Never |
|---|---|---|
| `bronos.gmail`, `.chat`, `.jira`, `.calendar` | sign in, fetch, answer with a feed, draw one item, mark read | sort, hide, rank, write anything else |
| `bronos.inbox` | the list, search, snooze, the day's events, passes clicks on | go online, talk to a model |
| `bronos.secretary` | reads items, gives each a group, a line, a reason and a deadline; asks a source to mark read | draw the list, reach Google or Jira |

None of the six ships with agentloft (the owner, 2026-12-29): each is a plugin of its own, in a repository of its own, installed
like anyone's (ADR 0030) and with what the public API gives. Each has `scope: app` (one backend, ADR 0004). While the plugin API
is not frozen they change together with it. Inbox in a project shows the sources that are on in that project. No guest
sees any of them.

## The feed (`inbox-feed`, version 1)

A source provides it, Inbox and Secretary collect it.

| Method | What it does |
|---|---|
| `describe()` | its name and what is in scope ("Inbox, last 7 days") |
| `snapshot(after)` | the list from what it already has, in pages of 200, never a call to the network |
| `open(id, where, agent)` | shows the item in its own view, `overlay` or `tab`; Send goes to a new tab of `agent` |
| `setRead(ids, read)` | marks at the source; refused when the source has no such thing |
| `content(id, rev)` | the item's full text in parts, for Secretary; the person can turn this off in the source's settings |
| `signIn()` | starts the sign-in, on the person's click, and answers at once; `sync` says how it ended |

Events: `items` (new or changed, always whole), `gone` (ids), `sync` (its state; the reader takes the
list again: 1,000 items do not fit in one message).

- **State**: `ok`, `signedOut` or `error`, with one line of text, the time of the data, and until when a source holds back.
  When it is not `ok` the last list stays, and Inbox says so above it.
- **An item**: `id`, `rev` (changes when something new happens, not when it is read), `title`, `preview`, `time`, `from`,
  `to`, `mentionsMe`, `read` (true, false, or null for none), `place`, `labels`.
- **An event** of the day: `id`, `title`, `start`, `end`, `people`. Calendar sends these in place of items.
- Everything is untrusted text, checked and cut by the reader; a bad item is left out and counted on the source's line.
  At most 1,000 items a source.
- The titles and previews are kept in the source's own storage, so the list is there at once after a restart. Full texts
  are only in memory.

**Jira has no read state**, so its plugin keeps its own marks, as cc-cockpit's does: Mark read works on an issue and changes
nothing in Jira. (The mock-up showed Jira without it.)

## Sorting (`inbox-sorting`, version 1)

Secretary provides it, Inbox uses it: the groups in order, and for an item and its `rev` a group, a score (the order inside
the group, never shown), a line, a reason, a deadline as the sender wrote it, and what it did or would do. Inbox calls
`wrong(item, group, note)`, `undo(item)` and `again()`.

- Without Secretary, Inbox groups by source, newest first. It has no rules of its own.
- What is not judged yet, or cannot be because the model is down, stands in "Not sorted yet". Nothing is hidden.
- Read items leave the list at once, whatever Secretary says.
- An item is judged once per `rev`; new instructions judge the unread ones again.
- From cc-cockpit's Secretary come the prompt, the fence around the item's text, the check of the answer, the corrections and
  their re-check. Left behind: Autopilot sessions, the Filed group, instructions per project, Inbox's own rules, Jev.
- **Marking read by itself** is Off, Test or On per source, Test at first. The model only names it. Secretary's code marks
  only an item that is new since it was switched on, still at the same `rev` and unread, that the instructions allow, and is not in the first group;
  at most 100 a day. Each has Undo, and an undone item is left alone.

## What agentloft itself needs

Four additions, each with its own ADR.

**1. A click that is handed on.** Today a call from one plugin to another arrives as the calling plugin's, without the
person's click (`handlers/plugin/services.rs`), so Gmail could neither start a sign-in nor bring its view to the front when
the person clicks in Inbox. A service call may carry the click behind it: `{ hand: true }`.
- Only the owner's, from the very window, at most 2 s old, never a guest's, an agent's or a timer's.
- It is used up: one click, one provider, one act there. The provider cannot hand it on again.
- It allows two things only: bringing the provider's own view to the front, and starting its own sign-in. Not files, the
  Trash, links or the clipboard.
- The provider still sees who called: the plugin, not the owner.

**2. A model server at home.** Plugins are refused every private address (ADR 0026), and the owner's model runs on one. A
manifest may declare a `server` setting. The person types one address, and agentloft asks in its own words before it is used
("Secretary may talk to http://studio.local:8080"). The daemon makes the requests, to exactly that host and port, follows no redirect,
and never reaches agentloft's own ports. Everything else private stays refused, and Deno's own rules do not change.

**3. Notes on a plugin's page (ADR 0065).** The notes of ADR 0061, for any view whose manifest says `notes: true`: core keeps the
notes, draws their panel and sends them; the page reports what is selected and draws the marks; the backend gives the item's
text.
- They work in an overlay and in a tab. A file stays as it is, in an overlay only.
- Send works without a note: the agent gets the item and is asked to wait for the question.
- It goes to a new Claude tab, or to what the person chose in Inbox's settings; ▾ offers the others.
- The item goes in between two marks, said to be other people's words. The line typed after it is core's own fixed
  text and holds nothing from the item, not even its title (ADR 0040).

**4. Plugins that keep running.** A plugin's backend starts when it is called and stops when idle. Inbox and the sources say
`keepRunning` in the manifest, so mail is fetched and the badge is right with every panel closed; the approval says so. And a
plugin that collects a service can call one provider by name, not only the project's pick.

## Signing in

- Each source's settings page is its own view, so the button is there already.
- Google needs the person's own app (client ID and secret), as now; the same one works in all three plugins. The setup text
  says to set it to "In production": in "Testing" Google ends every sign-in after 7 days.
- Gmail asks for `gmail.modify`: Google has nothing narrower for Mark read. The plugin has no code that sends, deletes or
  changes anything else, and a test checks every address it can call. Chat asks to read, and to set the last read time.
  Calendar asks only to read. Jira uses an API token.
- A sign-in ends in a window on the daemon's own computer (as today). Elsewhere, Inbox says so in place of the button.

## Showing an item

A mail's HTML is cleaned in the backend. Its own pictures show; pictures on the web are not loaded, since they tell the
sender that it was read, and the page has a button for them. Links open in the browser. The header has Mark read, Open in Gmail, and core's Notes, Send,
Move to a tab and Close.

## Commands

`aloft gmail list`, `show <id>`, `read <id>`, `unread <id>`, and the same for `chat` and `jira`; `aloft calendar`. They use
the same code as the feed. An agent may run them in a project where the plugin is on; an isolated agent and one of a guest's
may not. What `show` prints is fenced as other people's words.

## Order of work

The owner tries the build after 2, 3 and 4.

1. agentloft's additions but the model server's: the handed click, plugins that keep running, notes on a plugin's page.
2. Inbox and Gmail, without Secretary: sign-in, list, open, notes and Send, Mark read, snooze, search.
3. The model server's address, and Secretary in test mode.
4. Google Chat and Jira.
5. Calendar.
6. The commands, marking read for real, the setup guide, the release.

Tests use stand-ins for Google, Jira and the model server; none reaches a real account. Fixtures are made up.

## Not in this version

Claude as a backup when the model is down (the mock-up has a switch for it): items wait in "Not sorted yet". Autopilot, answering from Inbox, GitHub and Gitea, several accounts for one source, notifications for new items.
