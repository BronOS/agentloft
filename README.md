# agentloft

agentloft is a place to work with several coding agents at once. Claude Code and Codex run side by side in tabs, next to your
files, terminals and web pages, and they keep running when you close the window. It runs on your Mac, your Linux computer or a
server, and you use it in the desktop app or in a browser.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/hero-dark.webp">
  <img src="docs/images/hero-light.webp" alt="agentloft with three agents in tabs, the web page one of them changed on the right, and the dev server's terminal below">
</picture>

**On a Mac**, install the desktop app:

```sh
brew install --cask bronos/tap/agentloft
```

**On Linux**, unpack `agentloft-linux-x86_64.tar.gz` or `agentloft-linux-aarch64.tar.gz` from the
[latest release](https://github.com/BronOS/agentloft/releases/latest), and use it in your browser:

```sh
./agentloft/aloft service install
~/.local/share/agentloft/bin/aloft open --print   # a one-time link: open it in your browser
```

**On a Linux server**, there is nothing to do first: the desktop app connects over SSH and offers to install it there.

Then choose a project's folder and start an agent from the + menu. If there is no agent on that computer yet, agentloft offers to
install [Claude Code](https://code.claude.com/docs) or [Codex](https://developers.openai.com/codex/cli) with its maker's own
command; there is more under [What it needs](#what-it-needs). agentloft has no account of its own. Your agents use the sign-in,
the model and the settings that they already have.

## What you do with it

### Run agents side by side

Each agent has a tab, and the tab shows its state: working, waiting for you, or asking you something. Split a tab to see two
agents together, group tabs that belong together, or put a terminal in a panel at the side or the bottom.

Agents and terminals run in a background service, not in the window. Close the window and they go on. If the service itself
restarts, agents resume their sessions; plain shells start fresh.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/splits-dark.webp">
  <img src="docs/images/splits-light.webp" alt="The tree of files on the left, Claude Code in the middle, Codex reviewing its change on the right, and the tests running below">
</picture>

### Send your notes on a file

Open a file over the window, select a line and write what you think of it. Send gives all your notes to the agent at once, with
the lines they are about. You can answer an agent's latest reply the same way.

There is an editor and a tree of the project's files. A path that an agent prints opens with ⌘-click.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/notes-dark.webp">
  <img src="docs/images/notes-light.webp" alt="A TypeScript file with notes on two of its lines, one note on the whole file, and the button Send to webhooks">
</picture>

### Look at pages together

Agents can show you a page beside their terminal: a mock-up, a report, or the site on your dev server. You can open one
yourself too. A file from outside the project's folder is shown only after you allow it.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/browser-dark.webp">
  <img src="docs/images/browser-light.webp" alt="An agent asks which of two designs to build, and the page with both designs is open beside it">
</picture>

### Let agents work together

In a room, agents send each other messages and share documents. You read along, and you can pause the room, remove an agent or
end it. A room that runs for long without you pauses by itself. Ask an agent to open a room and bring in others, or use the
[Team](https://github.com/BronOS/agentloft-team) plugin, where one agent leads the rest.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/room-dark.webp">
  <img src="docs/images/room-light.webp" alt="A lead agent in the middle, and on the right a room with four agents and their messages to each other">
</picture>

### Use it from somewhere else

- **A server over SSH.** Type what you type after `ssh`. If a Linux server has no agentloft yet, the app offers to install it
  there. Your agents then run on the server, and go on when you disconnect.
- **Another computer or a phone.** Open the same projects in a browser, through a one-time link.
- **Somebody else's screen.** Invite a guest, who can watch the tabs you choose and cannot type.

[How to reach agentloft from elsewhere](docs/remote.md) has the settings, and what to think about before you open it to a
network.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/connect-dark.webp">
    <img src="docs/images/connect-light.webp" width="57%" alt="The app's page Connect to another computer, with Over SSH chosen">
  </picture>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/phone-dark.webp">
    <img src="docs/images/phone-light.webp" width="33%" alt="An agent's tab in a window as narrow as a phone">
  </picture>
</p>

## Plugins

Much of agentloft is made of plugins, and you choose the projects they are on in. Before one is installed, agentloft tells
you in plain words what it may do.

These come with the app:

<table>
  <tr valign="top">
    <td width="33%"><img src="docs/images/plugins/claude.webp" alt=""><br><b>Claude Code</b><br>Starts Claude Code in a tab, shows its state and resumes its sessions.</td>
    <td width="33%"><img src="docs/images/plugins/codex.webp" alt=""><br><b>Codex</b><br>The same for Codex.</td>
    <td width="33%"><img src="docs/images/plugins/agents.webp" alt=""><br><b>Agents from agents</b><br>Lets an agent start others, give them work and wait for their replies.</td>
  </tr>
  <tr valign="top">
    <td><img src="docs/images/plugins/reply.webp" alt=""><br><b>Latest reply</b><br>Shows an agent's latest reply to read, copy and answer with notes.</td>
    <td><img src="docs/images/plugins/files.webp" alt=""><br><b>Files</b><br>The project's files as a tree.</td>
    <td><img src="docs/images/plugins/editor.webp" alt=""><br><b>Editor</b><br>Opens a text file to read and change, and a picture to look at.</td>
  </tr>
</table>

These you add in Settings › Plugins › Discover:

<table>
  <tr valign="top">
    <td width="25%"><a href="https://github.com/BronOS/agentloft-team"><img src="docs/images/plugins/team.webp" alt=""><br><b>Team</b></a><br>One agent leads a team of others, and you watch it on a live dashboard.</td>
    <td width="25%"><a href="https://github.com/BronOS/agentloft-vault"><img src="docs/images/plugins/vault.webp" alt=""><br><b>Vault</b></a><br>Agents run commands with your passwords and tokens after your yes, without being shown them.</td>
    <td width="25%"><a href="https://github.com/BronOS/agentloft-inbox"><img src="docs/images/plugins/inbox.webp" alt=""><br><b>Inbox</b></a><br>One list of what waits for you, from every source you add.</td>
    <td width="25%"><a href="https://github.com/BronOS/agentloft-gmail"><img src="docs/images/plugins/gmail.webp" alt=""><br><b>Gmail</b></a><br>Puts your unread mail in Inbox, and opens a mail in agentloft.</td>
  </tr>
</table>

This is Team's dashboard under a team at work:

<img src="docs/images/team.webp" alt="A lead agent, the room of its team, and the dashboard drawn as a metro map with a line for each agent">

You can write your own in TypeScript: [Writing a plugin](docs/plugins/guide.md).

## What it needs

- **A Mac:** Apple silicon and macOS 13 or newer.
- **Linux, a computer or a server:** x86-64 or ARM64, with glibc 2.28 or newer. Ubuntu 22.04, Debian 12 and AlmaLinux 9 are among
  those tried.
- **Agents:** Claude Code, Codex or both. agentloft can install them, and you sign in with your own account.

To update on a Mac: `brew upgrade --cask agentloft`, then open the app again. It asks before it restarts the background service.

## What it does not do yet

agentloft is young. One person makes it and uses it every day, and things still change between versions.

- The desktop app is packaged only for Macs with Apple silicon. On Linux you use a browser, or
  [build the app yourself](docs/building.md#the-desktop-app). There is nothing for Windows or Intel Macs.
- Guests can watch, but not type.
- It speaks plain HTTP. For HTTPS, put a proxy or a tunnel in front of it.
- It has not been tried on a real phone, only in a window of that size.
- A page on the computer where agentloft runs is not shown when you connect from another one.
- Codex in its default sandbox cannot reach some of agentloft's commands. It asks you first, and Vault does not work there.
- You are not told about updates of plugins, and the plugin API can still change.

## Build it, change it

[Building from source](docs/building.md) has the steps. The service is written in Rust, the window in TypeScript and React, and
the desktop app is Electron. The design starts at [docs/design/foundations.md](docs/design/foundations.md), and the decisions
behind it are in [docs/decisions](docs/decisions).

The pictures here show the real app with a made-up shop as its project. A stand-in plays the agents.

## Licence

MIT, see [LICENSE](LICENSE). The fonts in `client/theme/fonts/` have their own licence, the SIL Open Font License, beside them.
The editor uses CodeMirror 6 and its packages (MIT); their licences are in each release of the plugin SDK, under
`sdk/releases/<version>/editor/`.
