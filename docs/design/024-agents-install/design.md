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
   says so and has a Start button.
5. Not found: `reason.rs` gathers the facts, and the strip above the tab says what to do. The daemon goes on looking every ten seconds
   when the installer ended well. Try again runs in the same tab.
6. The agent is signed out: `TabInfo.signIn` for that run, and the steps of its sign-in above it (`words.ts`), other ones for a person
   at that computer than for one elsewhere. The daemon asks the adapter every few seconds until it is signed in.

## Where things are

| | |
|---|---|
| The commands, the queue, the tab's change of hands | `daemon/src/agents/install/mod.rs` |
| Why it failed; the package manager's line | `daemon/src/agents/install/reason.rs` |
| Who may, and what a guest sees | `access.rs`, `TabInfo::private` |
| `~/.local/bin` on the PATH | `daemon/src/plugins/procs/env.rs` (`last_on`) |
| "Not now" | the store's `meta`, `agents_not_now`; a tab's `install` in `terminals` |
| The screens, loaded when first needed | `client/src/agents/install/` |

## Tests

No test runs a maker's installer. `testkit/stand-in-installer` puts the stand-in agent into the test's own home, behind a screen with a link that
must never reach a guest or a log; the knob `installer` names it, and a release build refuses it. The daemon's tests are
`daemon/tests/agents_install.rs`, the browser's `client/e2e/goals/34-install-an-agent.spec.ts`.

What only a clean server and the real programs can show: that the makers' commands work as they are, what their first screens look like, and
that the steps fit them.
