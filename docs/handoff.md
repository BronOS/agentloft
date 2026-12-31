# Handoff: what is next (2026-12-31, 0.13.0: agents installed from the app)

For a fresh session on any machine. Read `CLAUDE.md` and `docs/design/foundations.md` first, then this.

## Next

1. The Inbox family is public and in the index: Inbox v1.3.0, Gmail, Jira and Google Chat v1.2.0, Secretary v1.0.0 (`BronOS/agentloft-<name>`).
   Since 2026-12-30 a mail that Jira sent opens as its issue, with a switch to the mail (`docs/plugins/inbox-feed.md`, "Mails about an item"),
   and Jira, Gmail and Google Chat have their new looks (`docs/ux/screens/{mail-issue,jira-issue,gmail-mail,chat-talk}.html`). All of it is tested
   against made-up services only. The owner tries Jira and Google Chat on his work Mac, where those accounts are; to find out there: whether
   his company's Jira mails come from `jira@<site>`. On his own Mac Inbox and Secretary are installed from the index, Gmail and Jira are linked
   to `../agentloft-gmail` and `../agentloft-jira`, so their `main` is live there: work in a worktree. Then Calendar, then the commands and the
   marking for real (`docs/design/022-inbox/design.md`).
2. Team's own half is the branch `let-go` of `../agentloft-team`, Vault is public since 2026-12-29:
   `BronOS/agentloft-vault`, v1.0.0, in the index; the owner's own stays linked to `../agentloft-vault`, so its `main` is live. The owner tries
   `aloft team fire`, a member in a worktree and Code Mode after the update: no real agent has run them yet.
3. Then the Markdown plugin (`../agentloft-markdown`), the first one built on `view.file` and `editor.js`. The plugin API stays
   unfrozen until it works. Core's part of it is in 0.12.0 (ADR 0079,
   `docs/plans/completed/20261230-markdown-core.md`): a page shows pictures near its file, asks which files are there, follows links,
   saves a pasted picture, keeps a small value, draws the editor without line numbers, gets the places of notes, and takes ⌘B.
   The plugin is public since 2026-12-31: `BronOS/agentloft-markdown`, v1.0.0, in the index. Mermaid is for its 1.1.
   - Not verified: the desktop app (its window tests were not run; try ⌘B in a document and beside it), Linux.
   - The owner may notice: in Safari agentloft sometimes asks before it opens a link of a page (a key right after a tab switch, some
     taps), since Safari does not say in which page the person acted; Chrome and the desktop app do (ADR 0079). A second ⌘B outside a
     document's text does nothing until the focus leaves the page (ADR 0032).
4. Whether files open in an overlay by default the owner decides later. A drop on a real Codex tab is not tried.

## 0.13.0: agents installed from the app

- Claude Code and Codex are installed from the app by their makers' own commands, here and on a server (ADR 0082, `docs/design/024-agents-install/`).
  A guest sees an agent's tab only when a check made for that very run said in time that it was signed in.
- The app offers a server its newer version (ADR 0080, whose choices the owner has not reviewed yet), and Update all asks once (ADR 0081).
- A project's window comes back where it was. Plugins install with git 2.43. A file opened again while it closes keeps what is typed.
- The owner tries it next on two VMs: one on 0.12.1 (the update of a server), and an empty Ubuntu 24.04 (the first try, with both installs).
- Not verified: the real installers and the real sign-ins on their screens, a server with little memory or without `curl`.
- The Markdown plugin's 1.1.0 (properties at the top) goes out with it.

## 0.12.1: colours for more languages

From the owner's try-out of the Markdown plugin. A block of PHP in Markdown has its colours without `<?php` (`sdk/editor/src/languages/php.ts`);
Java, Kotlin, C, C++, C#, Swift, Ruby, XML, nginx and diffs have colours too, in files and in blocks. A file moved from a tab into an overlay
takes notes also when it is read slowly (`client/src/plugins/ViewFrame.tsx`).

## 0.12.0: what the Markdown plugin needs

A plugin's page that shows a file reaches what lies beside it (ADR 0079; item 3 above says what). For people little changes before the plugin is there:
the yes of a plugin's question, of Upload and of Replace takes no click in its first second, and a plugin's second question waits for the first.
Old test failures: `docs/backlog/two-tests-that-fail-on-main.md`.

## 0.11.3: the app downloads the package for a server

Installing on a Linux server over SSH failed at its first step in every release before: the app refused its own download. The owner connects
his Omarchy VM next; a whole install there is not verified yet.

## 0.11.2: updates of plugins, and what tabs may ask macOS for

A newer version in the index is said in Settings › Plugins (a notice with Update…, a badge) and in Discover; Check for updates reads the index now,
and the daemon does so five minutes after its start and daily. What is new is read from the plugin's own manifest, in the approval.

A program in a tab can ask macOS for what it can in iTerm: other apps (`osascript`), the camera, contacts, calendars, reminders, photos,
the location, speech, Bluetooth (`daemon/entitlements.plist`, texts in `daemon/Info.plist`). macOS asks once for each and the answer is
agentloft's, so it holds for every program in every tab. Not verified yet: the questions in a signed, installed app; try `osascript` first.

## 0.11.1: the microphone in tabs

Dictation in Claude Code was refused without a question: the signed daemon had the hardened runtime and no microphone entitlement.
`scripts/build-release` signs it with `daemon/entitlements.plist` now, and stops when it is missing. The owner dictates with it since
2026-12-30.

## 0.11.0: your own shortcuts

- A person's own key for any of the app's commands: Settings › Keyboard › Change (ADR 0078, mock-up `docs/ux/screens/shortcuts.html`).
- A tab that closes gives way to the tab the person came from, and a window opens on the tab they left (`client/src/main/trail.ts`).
- A pane's moves along its split are under Split in its menu.
- The question before a room ends loads when it is first asked for: the main chunk is at 299.6 of its 300 kB.

## 0.10.1: black terminals

- A tab switch draws on a new WebGL context, and the desktop app keeps `app.log` beside the daemon's log. The cause is not known yet:
  `docs/backlog/terminals-black-in-the-app-until-settings.md`.

By the owner's word no tests were run for this release, only the check that the packed app opens.

## 0.10.0: panes move along their split

- Move left, right, up or down in the split: in a pane's menu, and with the keys that focus the pane there plus Shift.
- The README is for people who do not know agentloft; building is `docs/building.md`.
- "Open a project" loads when it is first asked for: the main chunk had passed its 300 kB and is at 299.1, so the next feature in it has to
  move something out too.

Run: the client's, keymap's and desktop's unit tests, and the specs of splits, keys, tab rows, menus and projects. No full suites.

## 0.9.0: a server of the person's own

- A setting of the type `server`: the person types an address, agentloft asks before the plugin may use it, and `ctx.net.server` reaches that
  one server and no other (ADR 0077). For Secretary's model.
- A plugin's `settings.watch` hears that a secret was saved or cleared, and not what it is.
- The contract `inbox-sorting` (`docs/plugins/inbox-sorting.md`) between Inbox and a plugin that sorts it.

All suites passed on the branch before 0.8.0 was merged into it; on the merged code only the tests of what the two share.

Released on 2026-12-29, on GitHub and Homebrew, by `docs/releasing.md`: the Linux packages from GitHub, the Mac's package and app from the
owner's Mac, accepted by Apple and checked from the `.dmg`. Not run: the desktop's window tests, a real install and update (`--service`).

## 0.8.0: the keychain, and a signed Mac app

- The key to the plugins' secrets can live in the Mac's keychain (ADR 0076): `aloft secrets`, `aloft secrets migrate keychain`. Nothing
  moves by itself; the owner has not moved his yet. What is left: `docs/backlog/secrets-keychain-backend-and-migrate.md`.
- The Mac's package and app are signed with the owner's Developer ID and notarised, on his Mac: `AGENTLOFT_SIGN="Developer ID
  Application: Oleg Bronzov (JKFNBCQ2QS)"` for `build-release` and `build-app`, `AGENTLOFT_NOTARY=agentloft-notary` for `build-app`.
- A plugin's view closes without asking; Ask before closing a tab moved to Appearance.

By Oleg's decision the tests were stopped for the release. On the merged code passed: the client's unit tests 1,322, the desktop's, the
protocol's, clippy. NOT run on it: the daemon's (they passed on the keychain branch before the merge), `aloft`'s, and Playwright; two tests of
`client/e2e/ask-before-close.spec.ts` failed in a run whose daemon had not been rebuilt, and were not run again.

Released on 2026-12-29, on GitHub and Homebrew: the Linux packages from the release job (cancelled then, waiting for a Mac), the Mac's
package and app from the owner's Mac, accepted by Apple and checked from the `.dmg`. The real install and update (`--service`) was not run.
`scripts/check-app` can end with 1 after "good": its clean-up races with the app that is closing.

## 0.7.0: a plugin's command goes on as the caller's own

Oleg asked for it on 2026-12-29, for Vault: an agent runs `gh` with a token that it is not handed.
- The answer of a plugin's command may let the caller's own command after `--` run, with variables that the caller named, and hide texts from
  what it prints (ADR 0075). It is no protection against an agent that wants the secret. Codex in its default sandbox does not reach
  agentloft's socket, so it does not work there. Vault 1.0.0 uses it (`aloft vault run`); the owner tried it with the real Claude Code.
- Settings scrolls with the wheel over a plugin's page.
- Discover has Check now, and says when what is searched is installed.
- The red buttons (Uninstall) have dark words on the dark themes: white was at 2.9:1. It was so before; a test could not see it.
- Found, not fixed: a project plugin's own part of Settings never opens (`docs/backlog/a-project-plugin-s-part-of-settings-never-opens.md`).

By Oleg's decision only the tests around these changes ran, not the full suites:
the client's unit tests 1,323; the protocol's and `aloft`'s; the daemon's plugin tests, `no_secret_anywhere` and `agent_grant`; the
plugin SDK's 114; `deno-host` 59; and of Playwright the specs around plugins' pages, Settings, notes, overlays and accessibility, in
Chromium and WebKit. Not run for it: the desktop app's own tests, the rest of Playwright, the bench, a review by another model.

Released on 2026-12-29, on GitHub and Homebrew. The release job built and checked the two Linux packages; it was cancelled then, still
waiting for a Mac. The Mac's package and the app were built on the owner's Mac at the tag, and the app checked from its `.dmg`. The real
install and update (`--service`) was not run. From a tab of agentloft, unset `AGENTLOFT_*` before `scripts/check-release`: with the
tab's own token it fails.

## 0.6.0: plugins' panels, pictures and own files

Oleg saw and approved the looks of all of it on 2026-12-29, and asked for the release the same day.
- From his daily use: the number on a panel's icon is a filled badge; an overlay clicked for again comes up from under another one; a tab
  shown takes the window's size when nobody owns it (ADR 0071); a web page's icon is a globe; Claude Code and Codex have drawn icons.
- Files a plugin keeps itself open as any other (ADR 0070). Vault's half is its branch `open-files`, which needs 0.6.0.
- When a plugin comes on in a project, each of its panels is on the strip, marked "new"; its page in Settings lists them with Show. An
  update leaves a plugin's panels where they are (ADR 0072). Vault and Team still open their panel themselves, once per project. It is the
  same panel (their key is the view's id), but one closed before their backend first ran comes back once. Their own opening can go when
  they need 0.6.0.
- A room marks the member whose tab the window shows, and a plugin's page may know that tab (`view.onShownTab`, ADR 0073). Team's
  dashboard does not use it yet.
- Settings › Plugins shows each plugin's card, and its page a screenshot (ADR 0074). Made and waiting for their own repositories: cards of
  Gmail, Inbox, Team and Vault, screenshots of Inbox and Gmail. Discover makes its cards from the icons
  (`docs/backlog/pictures-in-the-plugin-index.md`).

The suites on the Mac: `cargo test` 2,207; the client 1,320; the SDK 296; the desktop's own 148 and 66 of its windows; Chromium 603, plugin
pages in a process of their own 64, WebKit 441 (all of it once before the review's fixes, then the 299 they touch). One Chromium test failed
once after the fixes and passed 50 times when repeated (`docs/backlog/the-tree-of-files-was-empty-once-in-a-test.md`). The bench is well
inside its budgets. A review (codex, sol) found twelve things: ten are fixed, two are left with their reasons (a size taken after a
reconnect is what ADR 0071 wants; a picture's short-lived token).

Released on 2026-12-29, on GitHub and Homebrew. The release job built and checked the two Linux packages; the Mac's package and the app were
built on the owner's Mac at the tag, and the app checked from its `.dmg`. The real install and update (`--service`) was not run.
The plugins' own browser tests: Gmail's pass. Those of Inbox and Vault need a change for this version, and Vault's repository does not have
it yet: a panel comes on the strip as new instead of opening, switching a plugin off and on puts it back, and a plugin's part of Settings
starts lower, so that a test scrolls before it clicks there. Team's click on a member failed once in a full run and passed three times.

## 0.5.0: what the plugins of Step 4 need

The owner gave his yes to the release on 2026-12-29, before the last tests ended, and before he had tried Inbox.
- Plugins call each other, hand on the person's click and keep running (ADRs 0063, 0064); core's notes work on a plugin's page
  (ADR 0065); a press in a plugin's page counts in Chrome and by touch (ADR 0067).
- The tabs are the head of the centre's card (ADR 0066).
- A service call names the agent behind it (ADR 0068); a plugin lets go of the members it opened, and opens one in a folder and a
  mode (ADR 0069).

The suites on the Mac, all green: `cargo test` 2,179; the client 1,287; the SDK 294; the desktop's own 148 and 66 of its windows;
Playwright: Chromium 583, plugin pages in a process of their own 62, WebKit in the 1,065 of both engines that the Team session
counted on the same code before its merge. The tests of Gmail, Inbox, Team and Vault pass on it in Chromium.

Released on 2026-12-29, on GitHub and Homebrew. The release job built and checked the three packages; GitHub had no free Mac for the app
again, so the Mac's package and the app were built on the owner's Mac at the tag (`scripts/build-release`, `scripts/build-app`) and the
app checked from its `.dmg`. The job's real install and update (`--service`) was not run for 0.5.0.
Not verified: dragging the window by its title row by hand, web pages while a panel opens in the desktop app, a real phone.

## 0.4.0: notes on a file, and two fixes in terminals

The owner asked for all of it on 2026-12-28, tried it the same day in a throwaway copy with the stand-in, and approved
the release.
- Notes on a file in an overlay, sent to an agent: ADR 0061, `docs/design/021-file-notes/`, goal 33.
- A command of the + menu is a line for the person's login shell, with their aliases: ADR 0062.
- The mouse moved while an agent's tab gives way to a new shell typed `35;1;10M` there. It types nothing now.

The owner checked all three in the installed 0.4.0 the same day, with the real Claude Code and his own alias `buu`: all work.
The desktop app's window tests were not run for it: nothing in `desktop/` changed but the version.

The suites on the Mac before the merge, all green: `cargo test` 2,122; the client 1,235; the SDK and the desktop's own;
Playwright: Chromium 544, WebKit 386.

Released on 2026-12-28, on GitHub and Homebrew. The release job built and checked the three packages, then found no free
Mac for the app in over an hour of tries, so the owner had the app packed on his Mac: `scripts/build-app` at the tag, from
the job's packages, and `scripts/check-app` on the app from its `.dmg`. The job's real install and update (`--service`)
was not run for 0.4.0.

## 0.3.0: files (Step 3.7)

Design `docs/design/020-files/`, ADRs 0055 to 0060, report `docs/spikes/step-3.7-files.md` with what is not verified.
The owner tried the editor, the tree, drops, the Trash, Reveal and downloads on 2026-12-26 and 27, and left the merge
and the release to Claude on 2026-12-27.

Released in the night of 2026-12-28, on GitHub and Homebrew. The release job checked the packages on seven Linux systems
for each processor type, and the app with a real install and update on GitHub's Mac. By hand on the owner's Mac: the
0.2.0 daemon's data, without a project in it, opened by 0.3.0. GitHub had few Macs free that night: a job cancelled
after 15 minutes without one is started again with `gh run rerun <run> --failed`.

The suites on the night of the merge:
- on the Mac: every suite but Playwright's passed (`cargo test` 2,114); Playwright: WebKit 374 passed, Chromium 529
  passed and 1 failed (`panels.spec.ts:631`, in the backlog); the desktop app 63 passed and 3 failed, the three that
  need an unlocked screen: they passed that evening, before the last two fixes of clicks in the tree;
- on GitHub's Linux (run 52207465197): 901 browser tests passed, 1 failed (a page that never loaded, in the backlog),
  all else passed; its Mac never ran: GitHub had none free.

## 0.2.0, released on 2026-12-25

The owner tried Steps 3.5 and 3.6 on the Mac in the installed app; what he found is in 0.2.0, on GitHub and Homebrew:
panels with icon strips (ADR 0053) that make room for the agent (ADR 0054), Ctrl+Tab over every tab, and the Latest
reply fixes (ADR 0040, amended).

He upgraded the same day and checked with the real Claude Code: Latest reply opens on a real answer and sends a note
back, and a room resumes and ends. The button was a little low; it is 3 px higher since, for the next release.

The suites at the release, on GitHub (`ci`) and on the Mac. No GitHub run was wholly green:
- browser e2e: Linux 601 passed, 1 failed (`close.spec.ts:128`, then 12 of 12 on the Mac); the Mac run was cut at 25
  minutes with 543 passed, 1 failed (goal 29, "a click on a member", WebKit) and the rest of the 621 not run;
- the timing tests that fail on GitHub's machines are in `docs/backlog/timing-tests-fail-on-github.md`.

## Where things stand

Steps 3.1 (daemon core), 3.2 (layout and desktop) and 3.3 (the plugin runtime) are done. Their reports are
`docs/spikes/step-3.1.md`, `docs/spikes/step-3.2.md` and `docs/spikes/step-3.3-deno.md`.

Step 3.4 (agents) is done. It was built and checked on the owner's Mac, and the owner tried it with the real Claude
Code and Codex and approved it. Its report is `docs/spikes/step-3.4.md`: what was built, the reviews, QA, the try-out,
and what is not verified. In short:
- **Adapters are plugins (ADR 0033).** The bundled Claude Code and Codex adapters run on them.
- **One status core computes for every agent tab**, from the adapter's hook reports.
- **The send gate puts in a text only when the agent waits for it**, with nothing the person is typing, and not while
  the person's own turn runs (ADRs 0036, 0039). A view's send may type one line of the person's words after its text
  (ADR 0040). Every send gets one outcome.
- **An agent keeps whose work started it (ADR 0034).** The owner's agent starts normally in an untrusted folder
  (ADR 0035).
- **No providers in agentloft: the agent's own config decides (ADR 0037).** Codex gets a home that core builds, and
  the person's hooks keep their trust there (ADR 0038).
- **Two more bundled plugins:**
  - Latest reply: a tab's latest reply, with notes sent back to an agent. It is Annotate's first form.
  - Agents from agents: `aloft agent list|open|send|wait`, so an agent can start and drive other agents.
- **Built from the owner's try-out:**
  - ask before closing a tab;
  - a folder picker and folder completion in New project;
  - the project menu and Share in the title bar;
  - the close button's side;
  - in the desktop app, a project in its own window.

Plugin API 1.0 grew `ctx.agents`, `view.sendToAgent`, a view's send default and `composeNotes`. The release is still
`1.0.0-dev`, so the API may still change shape.

The suites as QA counted them at the close, on `caa08de` on the Mac:
- `cargo test` 1688 passed, none failed;
- the SDK 242, and the plugin SDK's own 67; `deno-host` 57;
- client unit 731;
- Chromium e2e 322, none failed or flaky;
- the bundled plugins' own tests:
  - Claude Code 41 and Codex 34;
  - Latest reply 70 and 27;
  - Agents from agents 23 and 6;
- the stand-in 27;
- desktop unit 59, and its e2e 41;
- the bench's gates all pass, idle 17.8 MB.

Every command in `CLAUDE.md` passes, and none changed a file. WebKit e2e waits for the Linux run.

## Open from Step 3.4

Run these before relying on the parts they cover. Until then they are the step's open risks.
- **The by-hand probes added at the end** (`scripts/check-agent-clis`, run by the owner in an ordinary terminal, never
  from a tab, a test or CI):
  - the typed line's Enter in its two variants;
  - whether Codex turns bracketed paste on before its composer, and over which screens. A text queued for a new Codex
    tab is pasted once paste mode is on, so a start-up screen with paste on would take it.
  - Codex's quiet start at a resume.
- **The Linux half, on the owner's VM:**
  - the suites with WebKit e2e;
  - the peer rule's Linux path (`SO_PEERCRED` and the ancestry from `/proc`).

  Step 3.4 ran on the Mac only.

Backlog items filed in Step 3.4:
- `daemon-stop-inside-the-enter-wait.md`: a daemon stop while a delivery's Enter waits leaves the text unsubmitted.
- `isolated-agents-drive-their-own-children.md`: an isolated agent cannot drive the agents it opened.
- `linux-subreaper-for-the-peer-rule.md`: on Linux, a double fork escapes the peer rule to the local shell.
- `codex-sandbox-reaches-aloft.md`: in Codex's default sandbox a command cannot reach `aloft`. It is a known limit in
  the plugin guide.
- `agent-default-title-on-the-write-side.md`: an agent tab's default title is stored as if the person gave it.
- `compose-notes-names-what-it-is-about.md`: `composeNotes` always says "reply".

## Step 3.5, the Browser and rooms: merged on 2026-12-23

Built without a team and tried by the owner on Linux; the reports are `docs/spikes/step-3.5-browser.md` and
`docs/spikes/step-3.5-rooms.md`. The owner has since tried a page and a room in
the Mac's desktop app. Left:
1. a page and a room in Safari;
2. `scripts/check-agent-clis --only codex` by hand, on the Mac and on Linux: whether a real Codex runs `aloft room`
   without asking (ADR 0045).

The Team plugin's port is Step 4, on rooms. The owner called it one of cc-cockpit's most useful plugins.

## Step 3.6, first half: reaching agentloft from elsewhere

Merged on 2026-12-24 on Linux's checks, after the owner tried the desktop app with a second daemon; report `docs/spikes/step-3.6-elsewhere.md`, ADRs 0046 to 0048. Left for the
owner, by hand: the Mac (suites, the firewall's question, windows on another computer, the notification), Safari and a
phone, a second computer, a tunnel.

## Left from Step 3.6, second half

- Connecting over SSH is built (ADR 0049, report `docs/spikes/step-3.6-ssh.md`, with what is not checked yet).
- Installing and updating agentloft on a Linux server from the app is built (ADR 0051, report
  `docs/spikes/step-3.6-install.md`).
- `the-app-s-own-installers.md` (dmg, deb or AppImage, and updates) and `install-on-a-mac-over-ssh.md`.
- `secrets-keychain-backend-and-migrate.md`.
- The Browser's proxy for ports, and sharing a page with a guest (ADR 0041).

## Open backlog (`docs/backlog/`)

Before plugins are offered to anyone:
- `plugin-index-is-not-signed.md` and `tag-moved-and-update-banners-not-built.md`: the index, and what an update
  tells the person.
- `macos-reaper-misses-a-quick-orphan.md`: on a Mac, a plugin's program can still leave a process behind.
- `secrets-keychain-backend-and-migrate.md`: secrets are in a sealed file today.

Agents, beyond those filed in 3.4: `local-socket-is-a-way-out-of-an-agents-sandbox.md`. Its label says "before
isolated agents", and isolated agents shipped in 3.4. ADR 0034 names isolated mode and the CLIs' own sandboxes as the
boundary, and Codex's default sandbox refuses the socket (`codex-sandbox-reaches-aloft.md`). Decide whether it closes or
what it still asks for.

A plugin page and the keyboard (ADR 0032): `page-focus-pause-and-assistive-tech.md` (worth doing),
`page-focus-hover-gap.md`, `page-focus-tab-between-window-controls.md`, `execcommand-copy-in-a-plugin-page.md`.

Worth doing:
- Terminal fidelity: `dead-key-accent-doubled.md`, `emoji-newer-than-unicode-11-width.md`,
  `tab-stops-per-screen-and-on-resize.md`.
- Features asked for: `slots-inside-a-plugin-view.md`.
- Tests that fill `/tmp`: `sdk-test-bins-left-in-tmp-when-killed.md`, `desktop-e2e-fixture-leaves-tmp-on-timeout.md`,
  `suites-leave-tmp-as-they-found-it.md`.
- `e2e-flaky-on-the-mac.md`: two Chromium specs that fail now and then on the Mac.
- `plugins-reach-ipv6-local-addresses.md`, `visible-key-checks-in-a-headless-compositor.md`.
- For checking and team runs: `aloft-lacks-project-add-and-settings-grant.md`, `run-only-decision-ids-in-code.md`,
  `team-wait-cannot-tell-a-stale-waiter.md`.

Later: `aloft-plugin-init.md`, `answer-before-events-about-its-target.md`, `daemon-review-nits-step-2.md`,
`docking-entry-never-placed.md`, `grid-small-fidelity-gaps.md`, `guest-seed-skipped-after-another-event.md`,
`key-driver-nits.md`, `local-ports-for-plugins.md`, `memory-of-a-big-tab.md`, `model-lock-held-across-commits.md`,
`notbuilt-terminals-port.md`, `osc8-hyperlinks-not-in-snapshot.md`,
`palette-osc-can-carry-text-to-a-guest.md`, `plugin-program-exec-the-opened-file.md`,
`plugin-runtime-review-nits.md`, `restore-stats-folders-before-listening.md`,
`second-close-waits-on-the-store.md`, `settings-looks-different-from-the-mock-ups.md`,
`snapshot-size-and-attach-rate.md`, `tab-row-buttons-inside-the-tablist.md`,
`view-connect-twice-while-stopping.md`, `xterm-reset-outside-the-write-queue.md`.

## Lessons from the 3.4 run to carry over

- The real CLIs showed what no stand-in could. Claude Code takes an Enter that arrives in the same read as typed text
  as a newline, and Codex runs no hook before its first prompt. Both were found only with the real CLIs. A stand-in
  plays the facts already recorded. A rule about how another program reads its input needs a by-hand probe before it
  is called done.
- A rule that waits on another program reading should watch the program, not the clock. A fixed 50 ms pause after the
  kernel took the write still let a slow reader get the Enter with the rest. The Enter now waits for the agent's
  output.
- Reviewers who ran live reproduction scripts against a built daemon found the gate's worst defects. One example: a
  hook from the turn before ended the person's turn. The security review found the same defect by reading, and the
  reproduction showed it fixed.
- Show the owner early what an agent actually receives. The notes format was rebuilt after his first look at what
  Claude got.

## Lessons from the 3.3 run to carry over

- Test from the outside early. Until one test started a backend on the real host library, every unit test passed
  and no real plugin could start; black-box suites against a real daemon found what the unit tests of each area
  could not.
- Tests remove their throwaway folders when they end, killed runs included. Leftover test folders filled a 16 GB
  `/tmp` during verification, and the failure showed up elsewhere as a store error.
- A command that reads stdin must be asked to: `aloft <command>` hung in every tool shell whose pipe never closes,
  until stdin became opt-in (`--stdin`).
- Check an engine's behaviour before deciding on it. "Make the frame inert" was chosen and then found not to stop a
  page from taking the keys in either engine (ADR 0032).
- `deno task`, and `deno` without `--no-config` in `deno-host/`, rewrite the root `package.json`.

## Lessons from the 3.2 run to carry over

- The daemon promises no order between a method's answer and the events about what it did: a client or a test listens
  before it calls, and handles events first.
- A failure on one CI system only is read from its traces: a failed e2e uploads `client/test-results/` for five days.
  The Chromium project sends a Windows user agent on every system (`client/README.md`).
- WebKit runs off Ubuntu through Playwright's server in a container (`CLAUDE.md`, Commands).

## Lessons from the 3.1 run to carry over

- Before the owner's try-out, do every step you give him yourself in the running build; check light and dark themes
  and that everyday actions (new, close, rename) are visible to the mouse. In 3.1 he found about ten such issues
  himself.
- When the owner's answer may change a decision, tell the builder to hold until he answers (two settings were built
  twice in 3.1).
- No clock in tests: wait for a state or count events. Five CI failures in 3.1 came from timing assumptions.
- Keep the machine awake during long runs (`caffeinate -i` on macOS, `systemd-inhibit --what=idle:sleep` on Linux); an
  idle sleep stopped the 3.1 team overnight.
- Reviewers run what they doubt against the built daemon, not only read: the worst stall in 3.1 was found by probing.
