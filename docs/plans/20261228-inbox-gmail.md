# Inbox with Gmail: the first part of the Inbox family

External review: sol / high

**Corrected by the owner on 2026-12-29:** the Inbox family does not ship with agentloft. Each is a plugin of its own, installed like
anyone's. Gmail, built here in `bundled/agentloft.gmail`, is now the repository `agentloft-gmail` beside this one, as `bronos.gmail`, with
Google's stand-in (`testkit/google/`) and its specs (`e2e/`); its paths below are there. Inbox, first built in
`bundled/agentloft.inbox`, is one too: the repository `agentloft-inbox`, as `bronos.inbox`; tasks 8 and 9 name its paths. The contract
between them stays here (`docs/plugins/inbox-feed.md`, `testkit/inbox-feed/`).

## Overview

The first try-out of the Inbox family: Gmail as a source that only gives a feed and draws one mail, and Inbox as the one
screen that shows it, with Mark read, snooze, search, signing in, and notes sent to an agent. agentloft gets three additions
for it: a click handed on from one plugin to another, plugins that keep running, and the notes of files on any plugin's page.

**Read first, in this order:** `docs/design/022-inbox/design.md` (it wins over this plan where they differ) and the mock-up
`docs/ux/screens/inbox.html` (approved: what it shows is what is built).

**Not in this plan** (each gets its own after the owner's try-out): the model server and Secretary; Google Chat and Jira;
Calendar; the `aloft gmail` commands. The mock-up's groups Now, Today and so on need Secretary: here the list is by source.

## Context (from discovery)

- **Service calls.** `call_service` (`daemon/src/handlers/plugin/services.rs`) makes the provider's `CallFrom` with the
  principal `Plugin` and drops the owner's client. It uses `hosts.call`; `hosts.call_with` takes a click. The caller's
  click is `Hosts::click_of(key, cause_call)`, as in `handlers/plugin/files.rs`.
- **Who asks for the owner's client:** `owner_client` in `handlers/plugin/oauth.rs`, `cause_client` and `reveal` in
  `links.rs`, and `HostViewsOpen` with `Focus::Take` in `host_views.rs`. `Open` and `Reveal` then look at the gestures by
  connection and plugin (`plugins/effects.rs`), where the provider has none.
- **Notes on files:** `client/src/files/notes/`. Tied to a file: `Where` and the storage key (`store.ts`), `deskOf`
  (`desk.ts`), saving first and the targets (`sending.tsx`), the wording (`compose.ts`), overlay only (`Notes.tsx`,
  `files/OwnersFile.tsx`). The page's side is `view.file.takeNotes` (`sdk/view/src/`, `client/src/plugins/channel.ts`).
  A view's header is `ViewHeader` in `client/src/plugins/ViewHost.tsx`, also used in `Overlays.tsx` and `Panels.tsx`.
- **Sending:** `agents.send` may carry a typed line with a `placement`; under a `send` id it must be the backend's line.
- **Bundled plugins:** found by the `bundledRoots` knob. `agentloft.reply` is an app-scoped example; `agentloft.files`
  opens its own panel view (`backend/main.ts:198`). Only plugins on from the start are placed by core.
- **Limits:** a message 1 MiB; events 50 a second from one plugin to all projects together, never starting a backend; storage
  1 MiB a value; a service call 10 s, at most 60 s; a text for an agent 64 KiB of UTF-8.
- **One provider:** a service call goes to the project's one pick (`plugins/registry.rs` `provider`), and needs `uses`;
  `collect` only lists the providers.
- **Nothing starts a backend but a call,** and with no hold it stops after 60 s (`plugins/supervisor.rs`).
- **To port** (CommonJS to ESM, `Buffer` and `node:` to Web APIs): from `~/Projects/cc-cockpit-gmail/dist/lib`, keep
  `sanitize`, `css`, `entities`, `mime`, `limit`; adapt `client`, `http`, `poll`, `query`, `model`, `document`, `readstate`,
  `readable`, `content`; drop the rest. From `~/Projects/cc-cockpit-inbox/dist/lib`, keep `search`; adapt `sources`,
  `feed`, `state`. Bring their tests along.

## Development Approach

- **Testing approach**: regular (code, then tests in the same task); in task 1 the refusals' tests come first.
- Branch `inbox`, a commit or more per task, no push. `main` stays releasable.
- **Every task includes tests**, success and refusal, and ends with its suites green before the next one starts.
- After a protocol change: `cargo run -p agentloft-protocol --bin gen`. After a plugin API change: `pnpm -C sdk api` and
  `pnpm -C sdk release 1.0.0-dev`. Commit what they write. A new method needs its row in the sample tables of
  `daemon/src/router.rs` and `daemon/tests/agent_grant.rs`.
- Frontend tasks (3, 4, 5, 7, 9) use the `modern-web-guidance` and `frontend-design` skills first, and `docs/ux/README.md`.
- **No test reaches Google or a real account.** Mails in tests are made up. Never open cc-cockpit's stored data.
- Never run the real `claude` or `codex`; never touch the installed app's daemon (port 7433) or its data folder. From an
  agentloft tab run tests with `env -u AGENTLOFT_TOKEN`. Heavy runs one at a time, under the `guard`.
- No desktop e2e without the owner's word: it opens windows on his Mac.
- Keep this file in step with what is done; new work gets ➕, a blocker ⚠️.

## Testing Strategy

- Rust: `cargo test`, `cargo clippy --all-targets -- -D warnings`, `cargo fmt --all`.
- TS: `pnpm -C sdk typecheck`, `pnpm -C sdk test`, `pnpm -C client typecheck`, `lint`, `test`. The bundled plugins' own tests, from their folders
  (CLAUDE.md, Commands); Gmail's from its repository, `node scripts/test.mjs`.
- End to end in Chromium and WebKit: each task runs the specs it adds or touches; the whole suite in task 10.
- **Google's stand-in.** Everything Gmail's backend knows of the network is in one file, `backend/google.js`: the
  addresses and the one `fetch`. A test copies the plugin to a temporary folder, puts its own `google.js` there (answers
  from a JSON file beside it) and links the copy. The sign-in, which the daemon makes, goes to a local
  server through `netNames` and `netAllow`; the browser of a spec gets the consent page's address by `context.route`, so it
  never leaves for the real name. The fence in `plugins/deno.rs` stays as it is.

## Implementation Steps

### Task 1: Calling one source, and a click that is handed on [model: opus]

**Files:**
- Create: `docs/decisions/0063-a-click-may-be-handed-to-a-provider.md`
- Modify: `protocol/src/plugin/{host,since}.rs`, `daemon/src/handlers/plugin/{services,oauth,links,host_views}.rs`,
  `daemon/src/plugins/{click,effects,ports,supervisor}.rs`, `deno-host/src/ctx/services.ts`,
  `sdk/src/plugin/services.ts`, `plugins/test.{runtime,provider}/`, `docs/plugins/guide.md`

- [x] tests of the refusals first: a guest's, an agent's, a shell's and a timer's cause; a click over 2 s old, used before,
      or handed on a second time; a file, the Trash, a link and the clipboard on a handed click
- [x] `to: <plugin>` on a service call, for a service the manifest `collects`: only a provider that is on in the project;
      refused for any other, and for a service only in `uses` that is not the project's pick
- [x] `{ hand: true }` on a service call: takes the caller's click (it is used up) and gives the provider's call a handed
      click with the owner's client, good for 2 s from the press's last message, not from the hand-over; without a good
      click the call is refused, reason `noClick`; a call that never reached the provider gives the click back
- [x] the provider's `from` stays the calling plugin. The handed click is a field of its own there, never read from
      `client`, which already means a guest's
- [x] a handed click counts in `oauth.authorize`, `views.open` with focus and `views.reveal`, once, and nowhere else, and acts at once, with
      no notice; a sign-in from a window on another computer stays refused, with a reason Inbox can show
- [x] a sign-in outlives the call: `authorize` starts inside the handler, which answers at once, and what follows is the
      plugin's own work
- [x] tests: a provider that has to start first, a sign-in that ends after the call's deadline, a second one while the
      first waits, a double click
- [x] the ADR, the guide, the generated files
- [x] suites green
- [x] ➕ the window counts a click handed on as used (`client/src/plugins/notices.tsx`): else the person's next press within
      5 s is the same act, and is refused

### Task 2: A plugin that keeps running [model: opus]

**Files:**
- Create: `docs/decisions/0064-a-plugin-may-keep-running.md`
- Modify: `protocol/src/plugin/{manifest,since}.rs`, `protocol/src/plugin/validate/`,
  `daemon/src/plugins/{supervisor,registry,words}.rs`, `daemon/src/handlers/plugin/manage.rs`, `plugins/test.provider/`,
  `docs/plugins/guide.md`

- [x] `keepRunning: true` in the manifest of an app-scoped plugin: its backend starts with the daemon and when it is switched
      on in a first project, has no idle stop, and stops when it is on nowhere. Refused for a project-scoped one
- [x] the approval says it: "Runs all the time while it is on"; a plugin that gains it in an update is asked about again
- [x] a crash is handled as for any backend with a hold; the daemon's start does not wait for it
- [x] tests: start, switching on and off, two projects, a crash, the words, a plugin without it still stopping when idle
- [x] ➕ left from task 1, each with a test: `clickEnds` (`client/src/plugins/ViewHost.tsx`) is false for a plugin with
      `oauth` too, whose own sign-in page a browser would block; when a handed click leads to nothing (`elsewhere`, `busy`),
      the window hears that it was used, so the person's next press is a new one; a page that hands its click on cannot
      also use the same press for `view.openUrl`
- [x] the ADR, the guide, the generated files
- [x] suites green

### Task 3: File notes on a general base [model: opus]

**Files:**
- Create: `client/src/notes/` (what is general, moved)
- Modify: `client/src/files/notes/`, `client/src/files/{OwnersFile.tsx,files.css}`, `client/src/plugins/pageFile.ts`

- [x] a "subject" stands for what the notes are on: its storage key, name, wording, targets, how a note's place is
      checked and ordered, what to do before a send and after it; a file is the first one
- [x] the store, the desk, the panel, the note box, Send and its picker work on a subject; what is a file's stays in
      `client/src/files/notes/`
- [x] nothing changes for the person: notes kept by 0.4.0 are still there (the storage keys byte for byte, tested with a stored 0.4.0 value), and goal 33 and the unit tests
      pass with no change to what they check
- [x] unit tests for a subject that is not a file
- [x] suites green

### Task 4: Notes on a plugin's page [model: opus]

**Files:**
- Create: `docs/decisions/0065-notes-on-a-plugins-page.md`, `client/src/plugins/notes/`, `sdk/view/src/notes.ts`,
  `client/e2e/view-notes.spec.ts`
- Modify: `protocol/src/plugin/{manifest,view,since}.rs`, `protocol/src/plugin/validate/`, `daemon/src/plugins/views/live.rs`,
  `daemon/src/handlers/agents/send.rs`, `daemon/src/handlers/plugin/host_views.rs`, `client/src/plugins/{ViewHost,ViewFrame,channel}.*`,
  `client/src/main/{Overlays,Panels}.tsx`, `sdk/view/src/{types,channel}.ts`, `sdk/src/plugin/ctx.ts`,
  `plugins/test.runtime/`, `docs/plugins/guide.md`

- [x] a view's `notes: true` in the manifest, for the hosts `tab` and `overlay`; the window knows it from `ViewInfo`
- [x] `view.takeNotes` for any page: a selection is a quote and its place in the text, no line numbers; a helper in
      `view.js` for a plain HTML page reports it and draws the marks
- [x] the backend names the item when it opens the view (a key and a title), and gives its text only when it is sent:
      `ctx.views.onItemText(view, …)`. The notes are kept by plugin and key, so an item has them in an overlay and in a tab
- [x] the header has Notes and Send as a file's has; Send without a note works. The text is the item between two marks with
      a number new for each send, said to be other people's words, then the comment and the notes. An item over 40 KiB
      of UTF-8 is cut between two characters, and the text says so; notes that still do not fit are refused, as for a file
- [x] the typed line is one of two fixed texts of core's (with notes, without), nothing from the item in it; the daemon
      refuses any other line with such a view
- [x] the target: a new tab of the agent the view was opened with (`sendTo: { newTab }`), else as for a file; ▾ offers the others; after Send an overlay closes and a tab stays
- [x] only a `notes: true` view may name `newTab` without the right `agents.send`, and with no `typed`: core sends there, by
      the person's press. Such a view has no send of its own (`onSendText`, `sendToAgent`)
- [x] tests: the fixed lines, an item in Cyrillic at the limit, a view without `notes` still refused without the right, an item that contains the end mark, no text of a note reaching the page, a guest seeing none
      of it; the e2e in both engines; the ADR, the guide, the generated files
- [x] suites green

### Task 5: Gmail: signing in and its settings page [model: opus]

**Files:**
- Create: `agentloft-gmail/` (`plugin.json`, `backend/{main.ts,google.js,http.js,account.js}`,
  `views/settings/`, `test/`, `deno-test/`), `agentloft-gmail/testkit/google/` (the stand-in `google.js`, its mails, the sign-in server),
  `agentloft-gmail/e2e/gmail.spec.ts`
- Modify: `client/e2e/fixture.ts`

- [x] the manifest: scope app, `keepRunning`, `net` and `oauth` for Google's hosts only, `net: public` for pictures and links to open (task 7), settings:
      client ID, secret, days (7), minutes between polls (2), full text for Secretary (on); off by default
- [x] the settings view: Sign in, who is signed in, Sign out, what is wrong in plain words (a wrong client, a box left
      unticked at Google, a sign-in that ran out), and the steps for the Google app, "In production" among them
- [x] the token comes from `ctx.oauth` and is renewed there; it is in no log, no storage, no error text
- [x] `http.js` is the only way out: the origin fixed, GET, and one POST, `threads/{id}/modify`, with only `UNREAD`; a test
      goes through every address it can call and fails on any other
- [x] the stand-in, and tests against it: sign-in, refusal, a sign-in that ends, sign-out
- [x] ➕ the daemon tells a wrong client apart: `invalidClient`, beside `invalidGrant` (protocol, daemon, SDK)
- [x] ➕ Settings does what a plugin asks of the window, a link, a copy or a notice: only the main window did, so no sign-in
      opened from a settings page (`client/src/settings/plugins/Asked.tsx`)
- [x] ➕ from the review: a button for every state (`test/states.test.mjs` has them all); Cancel and Sign out win over a sign-in
      or a call on its way, and a sign-out with the store locked is finished later; a call never goes on with another
      account's token (task 6: it then fails as `cancelled`); the sign-in's own 5 min decide, not the call's
- [x] suites green

### Task 6: Gmail: the feed [model: opus]

**Files:**
- Create: `docs/plugins/inbox-feed.md`, `testkit/inbox-feed/` (good and bad examples both sides are tested with),
  `agentloft-gmail/backend/{poll,model,feed,readstate,mime,entities,limit}.js` with tests
- Modify: `agentloft-gmail/{plugin.json,backend/main.ts}`

- [x] `inbox-feed` version 1 written down as a contract: methods, events, items and states as in the design, and a limit for
      each field, so that a page of 200 of the largest items fits in one message. A page names the list's generation: a list
      that changed is read again from the start. `open` takes where and the agent for Send; `signIn` answers at once, and how
      it ended comes as `sync`
- [x] ➕ the setting **From**, as in the approved mock-up (`docs/ux/screens/inbox.html`, Gmail's settings, "Which mail"): Inbox
      (the default), Inbox with Primary only, or a label by its name; a label that is not there is said in plain words, and
      `describe()` names what is taken. Left out of task 5 because the plan did not name it
- [x] polling as before: history first, the whole list on a change, after a 404 and every tenth time; 429, `rateLimitExceeded`
      and 5xx make it wait longer, and it honours `Retry-After`
- [x] the last list is kept in storage in parts, so it is there after a restart; signed out or in error, it stays and the
      state says so
- [x] `setRead` marks at Gmail and tells the feed at once; when Gmail refuses, the item goes back and the caller hears why;
      `content` gives a mail's text, and nothing when that is switched off
- [x] events go to each project where Gmail is on, only what changed, many items in one event; past 100 changed items one
      `sync` in their place; an event refused as `limited` ends in a `sync` too, never in a lost change
- [x] tests: paging of 1,000 items, a mail that changes while it is marked, two marks at once
- [x] ➕ from the review: what may be wrong is in doubt and is read again by itself, soon and then ever less often
      (`backend/doubt.js`), for a thread as for the list; one thread Gmail never gives holds up no other; the state is never `ok`
      while looks are held back, and has `until`; the pace knows of the minute before a restart; unread mail is read first;
      `from.address` only when there is one and no other; `test/random.test.mjs` has events in any order and compares the list with
      the mailbox
- [x] suites green

### Task 7: Gmail: showing one mail [model: opus]

**Files:**
- Create: `agentloft-gmail/backend/{sanitize,css,document,pictures}.js` with their old tests,
  `agentloft-gmail/views/mail/`

- [x] the thread as in the mock-up, the newest message open; `notes: true`; an overlay or a tab, one view per thread
- [x] the mail's HTML is cleaned in the backend to a tree of allowed elements, and the page builds its elements from that
      tree: no HTML text is ever put in the page
- [x] its own pictures show. Pictures on the web do not load until "Show pictures", then come through the daemon
      (`fetchPublic`), for this mail only
- [x] a link shows where it goes and opens in the browser; attachments are listed by name and size, not opened
- [x] the header: Mark read or unread, Open in Gmail; Mark read closes the overlay
- [x] tests: the old cleaning cases, scripts, forms, styles that reach out, nothing asked of the web before the click
- [x] ➕ after its review: an agent gets nothing the person had no way to see, unmarked. Sizes, colours and places are decided in
      `sanitize.js` alone, bounded over nesting and along a row; a mail wider than the page says so; `agentloft-gmail/e2e/gmail-seen.spec.ts`
      draws random hostile mails and compares each word (`SEED=1 SEEDS=5000` for more by hand)
- [x] ➕ no loop over a mail grows faster than the mail, and one limit on the work of a whole mail (`work.js`): past it the mail is its
      words alone, and says so
- [x] ➕ one way to make text of a mail (`saying.js`): `content` of the feed and what an agent gets with notes are the same; the text
      maker of task 6 is gone
- [x] ➕ a forwarded mail is shown, not folded; the badge of a link that goes elsewhere is on fewer links and on more false ones; a
      link's address can be copied; pictures on the web come only for the person's press, also when the first ones are too old
- [x] ➕ the daemon deletes blobs past their hour by a timer, and all of them at a stop. A plugin cannot delete one itself:
      `docs/backlog/blobs-a-plugin-can-delete.md`
- [x] ➕ after its second review: a list's numbers and dots are made by us, the same for the page and an agent; only what surely draws
      something ends the count of nothing, a picture never; the page itself looks for cells that do not hold their words and sets
      them one below the other, and says where a mail goes on below pictures (`views/mail/fit.js`)
- [x] suites green

### Task 8: Inbox: its backend [model: opus]

**Files:**
- Create: `agentloft-inbox/` (`plugin.json`, `backend/{main.ts,sources,items,state,search}.js`, `test/`,
  `deno-test/`)

- [ ] collects `inbox-feed` from the sources on in the project; an event that comes while a list is being read is not lost; a
      source that is gone, stopped or slow never holds up the others
- [ ] every item is checked and cut as the contract says, bad ones counted on the source's line
- [ ] snooze by item and `rev`: it comes back at its time, or sooner when something new happens; Undo for Mark read and for
      snooze; search over what is loaded
- [ ] `keepRunning`, so the badge is right with the panel closed; no net capability at all; it sees no full text
- [ ] tests with `testkit/inbox-feed/` and made-up sources: reconnect, a lying source, 1,000 items
- [ ] suites green

### Task 9: Inbox: the screen [model: opus]

**Files:**
- Create: `agentloft-inbox/views/inbox/`, `agentloft-inbox/e2e/inbox.spec.ts` (goal 34)
- Modify: `agentloft-inbox/{plugin.json,backend/main.ts}`

- [x] the panel as in the mock-up, by source and newest first, and its second list, Snoozed and Read; it opens itself once in a project when Inbox is switched on,
      and stays closed when the person closed it
- [x] a click opens the item through the source, with the click handed on; the row's buttons are Mark read and snooze;
      keys as in the mock-up
- [x] each state: nothing on yet, first run, a source signed out with **Sign in**, an error, an empty list; from another
      computer the button is a line that says where to sign in
- [x] the badge counts unread items of the sources; it will count only the group Now once Secretary sorts
- [x] settings: where items open (overlay or tab), the agent a new tab of Send gets (Claude)
- [x] goal 34, with Google's stand-in, in both engines: sign in from Inbox, see mails, open one, note, Send to a stand-in
      agent, Mark read, Undo, snooze, search, the sign-in runs out and is renewed
- [x] suites green
- [x] ➕ "Show Inbox" in the command palette, for a panel that was closed. Other than in the mock-up: no gear and no "Set up Gmail" button, for a
      plugin cannot open a settings page (the words name it); core's list icon, for it has no envelope; settings are core's own fields; "Close an
      item once you mark it read" is left out, for the contract cannot say it to a source

### Task 10: Verify acceptance criteria [model: sonnet]

- [ ] go through the design and the mock-up line by line for what this plan covers; write down each difference
- [ ] every suite in Testing Strategy, the whole e2e in both engines, the bench (a flood of events beside the echo)
- [ ] a release build has neither plugin in it (`scripts/build-release`, `check-release`); each installs from a git tag
- [ ] no secret and no mail text in stderr, `access.log` or the store beyond the kept list (`daemon/tests/no_secret_anywhere.rs`)
- [ ] a try-out build on throwaway data with the stand-in, every step of it done once by the one who wrote it

### Task 11: [Final] Update documentation [model: sonnet]

- [ ] `CLAUDE.md` (state, layout, rules that are code), `docs/design/foundations.md`, `docs/handoff.md`
- [ ] `docs/inbox.md` for people: setting up the Google app, signing in, what Gmail's plugin can and cannot do
- [ ] the report `docs/spikes/step-4-inbox-gmail.md`, with what is not verified; backlog items for what was left

## Post-Completion

- The owner's try-out: first with the stand-in, then with his own Gmail, where he signs in himself.
- What only his account shows: Google's real consent page, whether "In production" ends the seven-day sign-outs, real mails'
  looks, speed with his number of mails.
- Merging and releasing need his word. The plan stays in `docs/plans/` until then.
