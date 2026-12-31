# A source for Inbox: `inbox-feed` 1.0

Inbox shows one list of what waits for the person: mails, messages, issues, the events of the day. Each comes from a **source**, a
plugin that provides the service `inbox-feed`. This page is that contract. It rests only on the public plugin API
([Writing a plugin](guide.md), [Another plugin's services](guide.md#another-plugins-services)).

A source fetches, holds a list, answers with it, and shows one item when asked. It does not sort, hide or rank, and it writes
nothing at the service it reads but a read mark. Inbox and Secretary, the **readers** here, do the rest.

```json
{
  "scope": "app",
  "keepRunning": true,
  "contributes": { "services": { "provides": { "inbox-feed": "1.0" } } }
}
```

`scope: app` is one backend for all projects, so one list and one sign-in. `keepRunning` lets it look for news with every page
closed. In the backend, `ctx.services.provide('inbox-feed', { describe, snapshot, … })` takes a function for each method below.

- `testkit/inbox-feed/examples.json` has items, events and states, good and bad, each with what a reader makes of it.
- `testkit/inbox-feed/reader.js` is a small reader that follows a list by the rules below. Test a source against it.
- The Gmail plugin (`bronos.gmail`, a repository of its own, `agentloft-gmail`) is a source: its `backend/feed.js` is the list with its numbers and events, and knows nothing of Gmail.

## Methods

Each takes one object. Refuse a call that a guest is behind (`from.guest`, or a principal of the kind `guest`) with the code
`refused`: the list is the owner's. Arguments that make no sense are `badParams`. Any method but `snapshot` and `describe` may fail as
`limited`, with `retryMs`: nothing was done, call it again after that.

| Method | Takes | Answers |
|---|---|---|
| `describe` | nothing | `{ name, scope, gives, can }` |
| `snapshot` | `{ after? }` | a page of the list, from what the source has. Never a call to the network |
| `open` | `{ id, where, agent }` | nothing |
| `setRead` | `{ ids, read, until? }` | `{ done, refused }` |
| `content` | `{ id, rev }` | `{ rev, parts, cut? }` or `null` |
| `signIn` | nothing | `{ started, state }`, at once |
| `refresh` | nothing | `{ looked }`, once it has looked |
| `openFor` | `{ key, mail, where, agent }` | nothing. [Mails about an item](#mails-about-an-item) |

**How long to wait.** A call ends after 10 s, or after the caller's `timeoutMs`, 60 s at most. For `setRead`, `content` and `refresh` a reader
gives about 60 s: the source may have to wait for a place in the service's quota. For the others 10 s are enough.

**`describe`**: `name` is the source's ("Gmail"), `scope` what it takes, in the person's words ("Inbox, last 7 days"; both at most
200 characters). `gives` is `items` or `events`. `can` names the methods it has besides `describe` and `snapshot`; a reader shows
no button for one that is missing. A source whose sign-in is a token typed in its settings has no `signIn`, and its state says where to
type it. All of it may change with the source's settings: a `sync` follows, and the reader asks again.

**`snapshot`** answers

```js
{ list: 1798459200000, total: 412, items: [/* at most 200 */], next: '1798459200000.200', state: { … } }
```

- `list` is the number of the list as it is now. It only grows, over restarts too. A source that does not keep it can start from
  the time in milliseconds.
- `next` is there when there is more: give it back as `after`. It is the source's own, at most 100 characters.
- **When the list changed since `next` was given, the answer is the first page of the new list.** A reader sees another `list`
  than on the page before, drops what it has, and goes on from there. So pages of two lists are never mixed.
- A list has 1,000 items at most, the newest first by `time`. What is left out is said in the state's text.

**`open`** shows the item in the source's own view, and answers `null`. `where` is `overlay` or `tab`. `agent` is the agent that Send in that
view goes to when the person picks no other, by its adapter's `contributes.agent.id` (`"claude"`, not the plugin's id), or `null`: the source passes it on as `sendTo: { newTab: { agent } }`, in a view with
[`notes: true`](guide.md#notes-on-what-a-view-shows). Call it with `{ hand: true }` from the person's click, so that
the view may come to the front, and the source opens it before it waits for anything. `notFound` when the item is gone. An agent that is not
offered in the project is no reason to refuse: the source opens the view without it, and the person picks one.

**`setRead`** marks up to 100 items at the service, and shows it in the list at once, before the service has answered.

```js
{ done: ['18f0a1'], refused: [{ id: '18f0b1', reason: 'busy', text: 'Gmail asks to wait. Try again in a few minutes.' }] }
```

- An item that is refused goes back to what the service said last, with an event.
- `reason` is `notFound`, `signedOut`, `busy` (try later), `offline`, `news` (only with `until`), or `refused`. Treat one you do not know as `refused`. `text`
  is one line for the person.
- Two marks on one item go to the service in the order they were made; the last one stands.
- A call that ran out of time is not undone: the mark may still arrive. The events say what became of it.
- A service that has no read state: the source keeps the marks itself, in its storage, and an item with a new `rev` is unread again. Or it
  says `read: null` and leaves `setRead` out of `can`.
- With Gmail an item is a whole conversation, and so is its mark: a mail that arrives in it at the same moment can be marked too.

**`content`** is the full text, for a program that sorts. The person can switch it off in the source's settings; then `can` does not
name it and the answer is `null`. It is `null` too when the item is gone, or has another `rev` by now.

```js
{ rev: '18f0a2', parts: [{ time: '2026-12-28T10:21:00.000Z', from: 'Mira', mine: false, text: 'Can you look at the retry …' }] }
```

- **It is what the person sees when they open the item**, and no more. A mail with an HTML and a plain part says what the HTML one
  shows; what a mail hides with a style is not in it. What is there to see and still not the writer's own words is marked: Gmail puts
  older mail that its page folds between `[Quoted text, folded on the page:]` and `[End of the quoted text.]`, a picture's own words
  into `[picture: …]`, the address behind a link after it as `<https://…>`, and a struck out text between `~~`. A text that has such a
  mark of its own is changed: it begins with `(`.
- `parts` are the messages, oldest first. `mine` is true for the person's own; `from` and `mine` may be missing.
- A part's `text` is at most 10,000 characters, all parts together 50,000. Beyond that the first part and the newest stay, and `cut`
  is true.
- One is fetched at a time, and a source limits how many a minute (Gmail: 20): past that the call fails as `limited` with `retryMs`.
  When the service cannot be asked, it fails as `unavailable`, with one of the reasons above.
- It is text, never HTML. Fence it before a model reads it: other people wrote it.

**`signIn`** starts the sign-in for the person's click (`{ hand: true }`) and answers at once with the state as it is now. How it ended
comes as a `sync`. `started` is false when nothing was started, and the state says why.

**`refresh`** is for the person's press on "look now": the source asks its service for what is new at once, and not when its own clock says so.
It is the usual look, not a reading of the whole list from the start. It answers when that look is over, and `looked` says whether it went well;
what it found comes as events, and what went wrong is in the state. Many calls are one look, and one that is under way counts. While the service
asks to be left alone there is no look, and the answer is `{ looked: false }` at once; so it is when nobody is signed in. A reader asks every source
that names it in `can`, by that alone and never by a source's id, and never on a clock of its own.

## The state

```js
{ state: 'error', text: 'Gmail asks to wait', at: '2026-12-28T10:40:00.000Z', until: '2026-12-28T11:40:00.000Z', why: 'wait' }
```

- `state`: `ok`, `signedOut` or `error`.
- `text`: one line for the person, at most 200 characters, or empty. With `ok` it is something worth knowing: that the first list is
  still being read, or that only the newest 1,000 are here.
- `at`: when the service last said that the list is right, or `null` for never. A new `at` alone sends no event.
- `until`: with `error`, when the source looks again by itself. A reader shows it in the person's own time. Optional. **A source that asks
  the service for nothing just now, because it was told to wait or because it failed, is never `ok`.**
- `why`: the source's own word for it, at most 40 characters, for a reader that knows the source. Optional.

**When it is not `ok`, the last list stays**, over a restart too. It goes when the person signs out, or signs in to another account:
then at once, from the storage too.

## Items

| Field | | Limit | |
|---|---|---|---|
| `id` | needed | 200 | the same for as long as the item is there. ASCII without spaces, `"` and `\` |
| `rev` | needed | 100 | another one when something new happened. Not when it was read, and not for the person's own answer. Characters as in `id` |
| `title` | needed | 300 | one line |
| `time` | needed | | when the newest thing in it happened: ISO 8601 in UTC, `2026-12-28T10:21:00.000Z` |
| `read` | needed | | `true`, `false`, or `null` when there is no such thing |
| `preview` | | 400 | the first words, one line |
| `from` | | 120, 254 | `{ name, address }`, either may be missing |
| `to` | | | `direct` (to the person), `cc` (a copy), or `group` (through a list, a space or a team) |
| `mentionsMe` | | | `true` when the person is named in it |
| `place` | | 120 | where it is: a label, a space, a project |
| `labels` | | 8 of 40 | what the service says about it |
| `key` | | 64 | the short name people know it by, `HARB-212`: [Mails about an item](#mails-about-an-item) |

Limits are in UTF-16 units, JavaScript's `length`. **A source sends clean text**: no control characters (line ends and tabs among them)
and no halves of characters, in items, events of the day and the state. In JSON one of those takes 6 bytes in place of 3. Of clean text a
page of 200 of the largest items is about 1.01 MB, which fits agentloft's limit of 1 MiB for one message; with others in it, the whole page
may be refused.

**`from.name` is whatever the sender wrote; rules are made of `from.address`.** A name can be somebody else's address
(`"ceo@corp.example" <x@evil.example>`), so a reader shows the address
beside a name that looks like one, or says that there is none. A source takes the address only from where the service has it, never
from a name or a comment, and leaves it out when in doubt. No address is proof of who sent a mail.

**All text was written by strangers.** It is plain text: a title `<img …>` is those characters, and nobody makes HTML of it. A reader
checks everything again:

- a text that is too long is cut, line ends and control characters become spaces, a half character becomes U+FFFD;
- an optional field of the wrong kind is dropped;
- an item without a good `id`, `rev`, `title`, `time` or `read` is left out and counted. An `id` or `rev` that is too long is never cut:
  it would be another one's.

One bad item never costs the list, and a source sees to the same: a mail it cannot read is left out.

### Events of the day

A calendar says `gives: 'events'`, and its `items` are these, in the list and in the event `items`.

| Field | | Limit | |
|---|---|---|---|
| `id` | needed | 200 | as above. Each day of an event that repeats has its own |
| `title` | needed | 300 | one line; for one without a title the source writes something |
| `start`, `end` | needed | | both a time in UTC, or both a date (`2026-12-28`) for whole days, `end` the day after the last. `end` is not before `start` |
| `people` | | 20 of 60 | names |

- **Which**: all that touch today or tomorrow by the clock of the computer agentloft runs on, also those that are over. More days may
  follow. The reader picks what it shows, so it has the new day at midnight. One that was called off is not in the list.
- **Order**: the earliest `start` first, and a date before the times of its day.
- There is no `rev`, so there is no `setRead` and no `content`: `can` has neither. What more there is to an event, `open` shows.
- Pages, numbers, events, the state and the check by the reader are as for items. One with an end before its start is left out.

## Events

A source sends these with `ctx.services.emit('inbox-feed', event, data, { project })` to each project where it is on
(`ctx.projects.watch`). A reader with one backend for all projects gets them once per project, and skips the copies by their number.

| Event | Data | |
|---|---|---|
| `items` | `{ was, list, items }` | new or changed ones, always whole, at most 100 |
| `gone` | `{ was, list, ids }` | no longer in the list, at most 100 |
| `sync` | `{ list, state }` | take the list again |

`list` is the number after the change, `was` the one before it. A source sends:

- only what changed, many in one event. When some are gone and others are new it sends `gone` first, with a number between the two;
- `sync` for more than 100 changes at once, for a new state, when `describe` would answer something else, and to a project where it was just
  switched on;
- `sync` after any event that agentloft refused, once `retryMs` is over. It allows 50 events a second per plugin and refuses more as
  `limited`. So an event may be refused, and no change is lost.

A reader keeps the number of the list it has, and:

1. on `sync`, reads the list again, whatever its number;
2. skips an event whose `list` is not above its own number: it has that already;
3. reads the list again when `was` is above its own number: something in between is missing;
4. else applies it, and takes over `list`;
5. while it reads pages, keeps the events that come and applies them afterwards by the same rules.

## Mails about an item

A tracker sends a mail about an issue that its own source has too. Such a mail opens as the issue, with a switch to the mail. All of
this is optional: a source or a reader without it works as before, and the mail opens as a mail.

**Which mail it is, the reader knows before the click**, for a click is handed on once and there is no second try. The tracker's `describe` has
`mailsFrom`: the addresses its service sends from (`["jira@acme.atlassian.net"]`, at most 10, in small letters), only while it is set up and
can show an issue, and `can` has `openFor`. An item of another source is about one of its items when its `from.address` is one of these
**and** its `title` names one: the first word of the form `ABC-12` (`[A-Z][A-Z0-9_]{0,49}-[1-9][0-9]{0,9}`, with no letter, digit, `_` or `-` beside
it). A key in the text or the preview counts for nothing: anybody may write one there. Neither is proof of who sent a mail, so nothing
more follows from it than which view opens.

**`openFor`** is `open` for such a mail: `key` is what the title names, whether or not it is in the tracker's list, `where` and `agent` are as in `open`,
and

```js
mail: { source: 'bronos.gmail', id: '18f0a1', time: '2026-12-30T09:48:00.000Z', read: false }
```

is the mail. The tracker opens its view at once and reads the issue after that. When it cannot, its view says so. On `noProvider`, or any refusal
before a view is there, the reader opens the mail.

**The switch.** Both views have a strip above their page: the issue's name and `Mail`. A press is the person's click in that view, so its plugin
hands it to the other one (`{ hand: true }`), and closes its own view once the other is there:

- to the mail: `open({ id, where, agent, about: { source: 'bronos.jira', key: 'HARB-212', id: '10212' } })`. `about` is what the mail is about, and `id` the
  item's in the tracker's list, left out when it is not in there. A source that does not know `about` shows the mail without the strip. The mail may have
  left the source's list since (archived, or read long ago): it opens still, when it is there. `about` counts only from the plugin it names.
- to the issue: `openFor` as above.

`where` is the kind of view the press was in, and `agent` the one that this view was opened with, so Send stays the same on both sides. Each
needs `"collects": ["inbox-feed"]` for it: with `uses` it would reach only the one provider that the project picked.

**Read marks.** `setRead` takes `until`, a time: what happened after it is news still, so an item with something newer is refused with the reason
`news`, and nothing is said to the person about that. Marking the mail marks the item it is about with `until` the mail's `time`, and marking the item in a
view that was opened for a mail marks that mail too. Marking the item in the list marks no mail.

## Versions

Within 1.x only optional fields, methods, reasons and events are added. Ignore what you do not know.
