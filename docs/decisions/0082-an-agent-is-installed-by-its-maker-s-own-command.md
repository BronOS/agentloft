# 0082. A coding agent is installed from the app, by its maker's own command

Status: accepted (2026-12-31; Oleg approved the mock-up and, after it, that Install also approves the agent's plugin). Adds to
ADRs 0023, 0033, 0034, 0037 and 0062.

## Context
Oleg installed agentloft from the app on a clean server. The next step was an agent, and there was none: the only way was `ssh` and
the maker's command by hand. After it `claude` was "not found", since the installer does not put `~/.local/bin` on the PATH.

Both makers have an installer for a person without administrator rights, a script behind `curl … | sh`. Its exit says nothing: with
no internet, or no curl, the pipe still ends with 0.

## Decision
**The daemon runs the maker's own command, as the person would, in an ordinary tab.**

- **The command is a constant** (`KNOWN` in `daemon/src/agents/install/mod.rs`), chosen by the agent's id. Nothing in a request is a
  part of it. The person reads it, whole, before it runs. It runs in their login shell (ADR 0062), so with their proxy. It starts in the
  home folder, without the PATH's relative folders: a project gives an installer no program.
- **The person's window alone starts it**: `agents.install` and `agents.notNow` have a capability of their own, `agents.install`, that
  an owner's device holds and nobody else: not a guest, a plugin or an agent, and not the local shell, which an agent's program can
  become by leaving its terminal's session (ADR 0034).
- **Installed means found.** When the installer has ended, the daemon looks for the program on the login shell's PATH, asked anew, and in
  `~/.local/bin`, and asks it `--version`. If it is not there the daemon looks for the reason itself, the surest first: exit 137, no curl, a
  full disk, whether the address answers. It reads nothing of the terminal. A program that does not answer is as good as none until its
  file changes, also for the next daemon, so Install stays offered.
- **`~/.local/bin` is on the PATH of agentloft's tabs**, last, unless it is there already, and of the two bundled adapters, which look for
  the programs there. So an agent starts from there, and `claude` typed in any tab works. Another plugin finds what the person's shell
  does, no more. agentloft changes none of the person's shell files. Where their own shell does not find the program, the
  window shows the line that would add it, to copy.
- **The agent takes the installer's tab**: the same terminal, the next run. It asks for a sign-in on its own screen, with agentloft's steps
  above it. agentloft reads, keeps and logs no link, code or key.
- **One installer at a time on a computer.** Others wait. A failed one holds the others until the person tries again or takes the other
  one instead. Closing the tab of one that runs or has failed gives up those that waited, so nothing is left that blocks another install;
  the next one starts only once the closed one has really stopped, and says so when that takes long. One that runs for ten minutes is said
  to take long, and never ended: a slow download is no fault, and closing its tab ends it. An install goes on when the window that asked
  for it goes: the person pressed Install. All of it is memory: a restart of the daemon stops an install and takes its tab away.
- **A guest sees neither.** An installer's tab is the owner's alone, whatever is shared, as a file in a terminal program is: not the
  screen, the title or that there is one. So is every run of an agent, until a check made for that very run says that it is signed in:
  what the adapter said before may be long past. The check begins with the run, and the agent does not wait for it, so a tab of an agent
  that is signed in shows to guests a moment later, by itself. Only a yes that arrives within three seconds of the start counts. A later
  one may be the person's own sign-in on that screen, whose words stay in the tab's history; so after no answer, a slow one or a no, that
  run stays the person's for its life. The price: a signed-in agent on a slow computer may stay hidden from guests. The dialog that shares
  a project names such tabs; Run again checks anew. That a run is hidden is kept with the run before its program starts, or it does not
  start, and holds across a restart of the daemon. An adapter that does not know whether its agent is signed in: for the two bundled ones
  that is a no; for another plugin's it is no obstacle, or its tabs could never be shared.
- **A first sign-in of Codex is kept.** Its home is a folder of agentloft's per terminal, with a link to the person's
  `~/.codex/auth.json` (ADR 0037). Before there is one, the link is made all the same, or the sign-in would go with the tab.
- **The installer runs as the person's own terminal would**: by their login shell, whose profile decides the PATH, and in their home
  folder. agentloft leaves relative folders out of the PATH it hands on; what the profile adds is the person's.
- **Whether an agent is there is core's own look** (the PATH's folders, nothing run), as its plugin does not run before its approval.
- **The home folder as a project**: a program that lies inside a project is refused to a plugin, so that a repository cannot give it one.
  Where the project is the home folder, or holds it, that would refuse `~/.local/bin`; for the two bundled adapters it does not count.

**Install also approves agentloft's plugin for that agent**, or the person would be asked twice for one wish.

- It is the ordinary approval (ADR 0030): the window stages the bundled plugin when the agent is picked, shows the daemon's own
  words for that stage beside the button, and approves that stage. A stage is one plugin, one source and one manifest, so nothing else
  can be approved by it. The button takes a press only a second after the words are there. A stage that is not just that plugin, new here
  (another id or source, kept data to decide about), is let go: the install then approves nothing, and the tab asks once the program is
  there.
- **In the desktop app the system's dialog stays** (ADR 0023), one for each agent. The one question for many plugins (ADR 0081) is for
  updates from a plugin's own repository, which the person approved before; a first approval does not fit it, and it stays so.
- **A window on another computer's daemon has no system dialog**, for this approval as for any other of a plugin (ADR 0048): that computer's
  approvals are not this one's business, and the app gives that page no way to ask. The button that waits a second stands there alone.
- **"Don't Allow" installs nothing** for that agent, and the window says so. The other one goes on.
- **A failed install keeps the approval.** It lets agentloft start a program that is not there; Try again must not ask the same again;
  and the plugin's page turns it off.
- It is on in every project then, as after a first start.

## Alternatives
- Downloading the program ourselves: we would have to follow each maker's layout, checks and updates.
- Running the installer unseen, with a bar: a person could not see what somebody else's script does on their computer.
- Writing the PATH into `~/.bashrc`: it is the person's file, and one of several.
- A method that installs and approves in one call: a second way to approve, with rules of its own.

## Consequences
The two commands are facts about others: when a maker changes the address, agentloft needs a release. An agent of another plugin has no
Install. Where the person types `/login` in an agent's tab that they share, the guest sees that screen: agentloft cannot tell it from any
other. A `~/.profile` that sets the PATH anew (root's on Debian) takes `~/.local/bin` away again in a login shell there.
