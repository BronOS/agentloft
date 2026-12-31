# Design: installing an agent from the app

Approved by Oleg on 2026-12-31 with the mock-up, `docs/ux/screens/agents-install.html`; every screen follows it. The decision is ADR 0082.

## The way through

1. An empty project on a computer with no agent asks which ones the person wants (`Question.tsx`). "Not now" is kept by the daemon for the
   computer, until an install. Install is also in the + menu, "Agent and model…" and Settings › Agents, for each agent that is missing.
2. The window stages the plugins of the picked agents, shows their commands and what the plugins may do, and on Install approves each
   and calls `agents.install`.
3. `daemon/src/agents/install/` opens a tab that prints the command and runs it, and follows it: `next`, `running`, `installed`, `failed`
   (`AgentInfo.installing`, sent with `agents.changed`, so every window sees the same).
4. The program is found: the tab becomes the agent's (`take_place`), and the next one starts in a tab behind it. Its plugin is not on: the tab
   says so and has a Start button, and the agent opens as soon as the plugin is on, however that came.
5. Not found: `reason.rs` gathers the facts, and the strip above the tab says what to do. The daemon goes on looking every ten seconds
   when the installer ended well. Try again runs in the same tab. An installer that runs for ten minutes: the strip says so, and what stops it.
   Closing the tab of an installer that runs asks first; that, or closing a failed one's, drops the agents that waited for it.
6. Every run of an agent starts with `TabInfo.signIn`, which hides it from guests, until the check made for it says that it is signed in
   (`detect::RunCheck`). The agent's start does not wait for that check, only the guests' view does. The agent is signed out: it stays,
   and the steps of its sign-in above it (`words.ts`), other ones for a person at that computer than for one elsewhere. The daemon asks
   the adapter every few seconds until it is signed in. That is for the person's windows alone: only the run's own check, within three
   seconds of its start, ever shows it to a guest. The dialog that shares a project names the agents' tabs it hides (`InviteDialog.tsx`).

## The jobs

One task (`tend`) follows all jobs. An exit, a closed tab, a plugin that came on, or ten seconds without any of these only wake it; it then
looks anew at how things are (`step`) and does the one next thing. What takes long (the program's `--version`, the look for a reason, the
agent's start) is done without the lock on the jobs, and counts only if its job still stands as it did. A job ends in `Inner::end` and nowhere
else, by its own number and run, so no order of events can leave one behind that blocks the others, and none ends another's. A closed
installer stays in `Inner::stopping` until it is gone; the next install waits for it (`Installs::stopped`).

## Where things are

| | |
|---|---|
| The commands, the queue, the tab's change of hands | `daemon/src/agents/install/mod.rs` |
| Why it failed; the package manager's line | `daemon/src/agents/install/reason.rs` |
| Who may, and what a guest sees | `access.rs`, `TabInfo::private` |
| `~/.local/bin` on the PATH | `daemon/src/state.rs` (`with_our_path`, a tab's); `daemon/src/plugins/procs/env.rs` (`agents_path`) |
| "Not now"; a program that does not answer | the store's `meta`, `agents_not_now` and `agent_broken.<agent>` |
| A tab's installer, and whether a guest may see its agent's run | `install` and `sign_in` in `terminals` |
| The screens, loaded when first needed | `client/src/agents/install/` |

## Tests

No test runs a maker's installer. `testkit/stand-in-installer` puts the stand-in agent into the test's own home, behind a screen with a link that
must never reach a guest or a log; the knob `installer` names it, and a release build refuses it. The daemon's tests are
`daemon/tests/agents_install.rs`, the browser's `client/e2e/goals/34-install-an-agent.spec.ts`, the desktop app's `desktop/e2e/install-agent.spec.ts` and `far.spec.ts`. A test daemon
without the knob installs nothing.

What only a clean server and the real programs can show: that the makers' commands work as they are, what their first screens look like, and
that the steps fit them.
