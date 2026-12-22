# Step 3.4: agents, what was built and how it was checked

Built on 2026-12-20 and 2026-12-21 on the owner's Mac, by a team of Claude sessions. The step's last commit is
`caa08de`: 476 files changed since main, about 55k lines added. The owner tried it in the desktop app with the real
Claude Code and Codex, and approved it ("looks good now").

## What was built

The design is ADRs 0033 to 0040 and foundations §4 and §5. In short:

- **Adapters are plugins (ADR 0033).** A plugin declares `contributes.agent` (id, label, mark, refused prefixes, an
  isolated mode, replies, a home) and answers `detect`, `launch`, `resume`, `onHook`, `trusted` and `latestReply`.
  Core owns the rest, the same for every agent:
  - the record and the launch checks;
  - one status precedence: `starting`, `busy`, `waiting`, `needsYou`, `exited`, `unknown`;
  - `aloft hook`, the hook path a CLI's hooks run;
  - the skill folders, and a home per agent terminal for a CLI that needs one.

  An adapter whose CLI runs no hook before its first prompt says `quietUntilPrompt`. The agent then shows `waiting`
  once its prompt is up.
- **An agent keeps whose work started it (ADR 0034)** for its terminal's life. A token-less `aloft` inside a terminal
  is read as that terminal's agent. An agent started from a guest's work, or of no known origin, is isolated.
- **The owner's agent starts normally in an untrusted folder (ADR 0035).** Its CLI asks its own trust question in the
  tab. A guest's start there is refused unless the agent's own config trusts the folder.
- **The send gate (ADRs 0036, 0039, 0040).** A text goes in only while the agent waits at its prompt, with nothing the
  person is typing on the line, and at most one text per turn.
  - It waits while the person is still in their own turn. This holds after their Enter, until a turn begun after it
    has ended, or 3 s if none begins.
  - The person's first burst of keys answering a question doesn't count as a draft.
  - A view's Send to agent may type one line of the person's own words after the pasted text. The Enter then goes
    on its own, once the agent has read the rest.
  - If the agent does not start on a delivered text within 10 s, the tab says so and the queue holds.
  - Every send gets exactly one outcome.
- **No providers (ADRs 0037, 0038).** The agent's own config decides the model and the provider. Codex gets a home
  that core builds: the person's `config.toml` is copied in, and their `auth.json` and Codex plugins are linked. Hooks
  the person trusted keep their trust in that home.
- **Bundled plugins**, each approved by the person before it runs:
  - the Claude Code and Codex adapters;
  - Latest reply: a button on an agent's tab that shows its latest finished reply. The person can add notes to
    passages and send them back to that agent or another one. This is Annotate's first form.
  - Agents from agents: `aloft agent list`, `open`, `send` and `wait`, so an agent can start, prompt and wait for
    other agents in its project. A skill teaches Claude and Codex the command.
- **Plugin API 1.0, still `1.0.0-dev`.** The additions:
  - `ctx.agents`: `kinds`, `list`, `watch` (the tab's title included), `open` with a name, `send` with an outcome,
    and `latestReply`;
  - a page's `view.sendToAgent`, and a view's send default with its declared line;
  - `composeNotes`, the one format for a person's notes.
- **Screens:**
  - the + menu's agents and the start dialog;
  - Settings › Agents, built from what the adapters detect;
  - each agent tab's status mark and notices;
  - the Send to agent popover and split button.

Decided while building and checking:
- Only the answer to a question is exempt from the draft.
- The person's turn holds the gate until a turn of theirs has begun and ended.
- A view opened again under its key takes the send default it names.
- A send from an overlay that the agent took at once closes the overlay and shows the agent's tab.
- An agent's info carries its tab's title.
- Latest reply opens on the latest finished reply and never loses notes without saying so. Notes sent from an earlier
  reply name its time and tab.
- Ctrl-U no longer clears the draft.
- A delivered text the agent does not start on stops the tab's busy.
- Codex's quiet start, and the person's Codex plugins linked into its home.

Asked for at the try-out and built in the step:
- A setting "Ask before closing a tab": Never, When it's running something (the default) or Always. Each project can
  have its own value, and the dialog offers "Don't ask again in this project".
- In New project, a folder picker in the desktop app, and folder completion as the person types. Completion uses a new
  owner-only method, `folders.list`.
- The project menu and Share in the title bar (mock-up approved first). On macOS the system title bar is hidden;
  GNOME and KDE keep the system frame.
- A setting for which side the close button sits on, for tabs and overlays (Left by default).
- Menus close on a second click.
- In the desktop app, a project always opens in its own window.

## How it was checked

**Tests never run the real CLIs.**
- A stand-in program (`testkit/stand-in-agent`) plays a plain agent, Claude or Codex in a pty. It uses recorded
  `--help` texts and hook payloads.
- A test daemon finds programs on a system-only PATH, with the stand-in's shims first.
- An e2e run fails unless `claude` and `codex` resolve to those shims.
- QA's test plugins `test.agent` (an adapter) and `test.sender` (a sender) drive the API from outside.

What the suites cover:
- The goal specs `client/e2e/goals/21` to `27`, one per goal of the step's brief.
- Further agent specs: first start, the walkthrough, keys and runs, Latest reply's notes, the mock-up pairs.
- The send gate is a property test against a model: at most one delivery per turn, never one outside `waiting`, with
  paste mode off or a draft, and every send settles exactly once.
- Each bundled plugin has its own tests.

**Code review**, six rounds. From round 1 on, it ran live reproduction scripts against a built daemon as well as
reading the code:
1. Round 0 read the whole build (`c6483b7...bdcb5b1`, 333 files).
2. Rounds 1 to 3 read the fixes and Latest reply's notes, and ended at `dfd3cee` with "no must, no should: clean but
   for 5 nits".
3. Round 4 read the try-out's additions, with two short rounds on when the Enter goes in.
4. Round 5 read up to `1e1b371`: clean.

The most serious findings, all fixed:
- A Stop from the turn before, or a tool hook of the turn still running, ended the person's turn. A queued text was
  then pasted into the follow-up they were typing. This is now ADR 0039's rule, and the reproduction that failed 3 of 3
  passes.
- Sending notes wiped the notes added after the text was composed.
- A send lost its outcome when its view closed first.
- `aloft agent wait` could not wait past a command's 30 s. It now answers within 25 s and is run again.
- `aloft agent open --prompt` ignored a refused prompt and reported success.
- The Enter could reach a slow agent in the same read as the typed line, so the text sat unsubmitted. The Enter now
  waits for the agent's output.
- A key pressed before the 10 s watch ran out did not count, so the "did not start" notice held the queue over an
  empty prompt.
- `pnpm -C sdk test` hung about 30 minutes after passing.
- On macOS, a process of another user read as gone, so Run again was refused.

**Security review**, in rounds beside the code review's. It also read each sensitive addition before it merged: folder
completion, the typed line, and Agents from agents' limits.
- Its round 2 had no must. Its one should was the same defect as the code review's turn finding, fixed in the next
  round.
- Its earlier rounds' findings were fixed, decided or left with a reason. Two examples:
  - the line separators that made the Markdown renderer slow;
  - what an answer to a question may cover.
- Left in the backlog, each with its reason:
  - an isolated agent cannot drive the agents it opened;
  - on Linux, a double fork escapes the peer rule until the daemon is a subreaper.

**QA**, a blind pass:
- It built the stand-in, the two test plugins and the goal specs.
- The Latest reply round found three gaps, all fixed: the sent text did not name the tab, a delivered send left the
  overlay open, and closing the reply's tab closed its overlay.
- QA ran a final full round on `1e1b371`, and targeted runs after the later fixes.

QA's close round on `caa08de`, on the Mac: every command in `CLAUDE.md` passes, and none changed a file.

| Suite | Passed |
|---|---|
| `cargo test` | 1688, none failed |
| SDK (`pnpm -C sdk test`), and the plugin SDK's own tests | 242, and 67 |
| `deno-host` | 57 |
| Client unit (`pnpm -C client test`) | 731 |
| Chromium e2e | 322, none failed, none flaky |
| Bundled plugins' own tests | Claude Code adapter 41, Codex adapter 34, Latest reply 70 and 27, Agents from agents 23 and 6 |
| The stand-in (`cargo test -p stand-in-agent`) | 27 |
| Desktop unit, and desktop e2e | 59, and 41, none failed |
| Bench (release) | All gates pass; idle 17.8 MB |

WebKit e2e is not among them: it waits for the Linux run (below).

## The try-out

Before the owner's run, a team dry run in Chrome used the stand-in as Claude and Codex. It found about fifteen issues
in Latest reply's overlay. Several led to the decisions above. Among them:
- the list's numbering;
- the title row not naming the tab;
- an unsent note on an earlier reply lost without a word;
- the overlay staying open after a send;
- the button gone while the agent worked;
- two time formats;
- Ctrl-U taken as clearing the draft.

The owner tried it on the Mac in the desktop app, with the real Claude Code and Codex:

| What the owner found | Now |
|---|---|
| He asked for a question before a tab closes | The "Ask before closing a tab" setting |
| No way to pick a folder in New project | A folder picker in the desktop app, and folder completion everywhere |
| Notes reached Claude as pasted material, not as his request, with a "data, not instructions" label, global notes unmarked and quotes not set off | The typed line after the paste, and a new notes format: each quote marked `>`, its note on the next line, a note with no quote marked "(whole reply)" |
| Menus did not close on a second click | Fixed |
| The project menu and Share sat on the tab row | Moved to the title bar |
| He wanted to choose the close button's side | A setting, Left or Right |
| He wanted to tell an agent to open another agent and give it work | Agents from agents. He checked it with the real CLIs: Claude opened a Codex tab, sent it a review and waited for its reply. One bug: `aloft agent list` showed "Codex", not the name given; fixed |
| "Open a folder…" opened the project in the same window | A project always opens in its own window in the desktop app |
| Guest links should use his own domain, and the daemon should listen beyond localhost | Step 3.6, as planned (`docs/backlog/remote-public-address-and-listen.md`) |

Found only with the real CLIs (no stand-in could have shown these):
- **Claude did not submit a text sent with a typed line.** Claude Code reads the keys after a paste ends in one read,
  as typed text, and reads a CR among them as a newline. So an Enter that came with the line was never submitted. The
  Enter now goes in a write of its own. The owner checked that Claude then submits on its own, with the Enter sent
  50 ms after the paste and the line. The review then showed that a slow reader could still get the Enter in the same
  read, so it now waits until the agent's output shows it read the paste and the line and has been quiet for 50 ms
  (1 s at most). That final form rests on the stand-in and the review's reproductions; its by-hand probe with the
  real CLIs is not run yet (below).
- **Codex's first text waited for good.** Codex runs no hook before its first prompt; its session-start hook comes
  with that prompt. So a new Codex tab never reported, and the gate held its first text. The Codex adapter now says
  `quietUntilPrompt`, and its session-start hook only names the session.
- **Codex keys hook trust by path**, so a copied config lost the trust of the person's own hooks. The owner's run of
  the by-hand script `scripts/check-agent-clis` showed this (ADR 0038).
- **The person's Codex plugins were missing from its home.** The copied config enables them, so Codex logged them as
  not installed. Their folder is now linked.

## Not verified

- **The by-hand probes added at the end of the step**, in `scripts/check-agent-clis`, which the owner has not run:
  - the typed line's Enter in two variants (the CR with the line, and the CR in its own write);
  - whether Codex turns bracketed paste on before its composer is up, and over which screens. If it does, a text
    queued for a new Codex tab could go into a start-up screen: this is the quiet start's open risk.
  - Codex's quiet start at a resume, and a first prompt pasted the moment paste mode comes on.
- **The Linux half**, run on 2026-12-22 on the owner's Linux machine (Arch), after the merge:
  - every suite, with WebKit e2e in a container, and the peer rule's Linux path, also for an `aloft` started with
    `setsid`;
  - it found two daemon bugs, both fixed: an agent's first hook was lost when it came while the start was still being
    recorded (the tab stayed "starting"), and an earlier run's exited but uncollected process counted as alive, so
    the tab did not start again. The other failures were in the tests.
- **A daemon stop inside the Enter's wait** can leave the text unsubmitted in the agent's prompt, though the send was
  reported delivered (`docs/backlog/daemon-stop-inside-the-enter-wait.md`).
