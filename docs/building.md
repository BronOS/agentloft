# Building agentloft from source

To use agentloft you do not need this page: the [README](../README.md) says how to install it.

agentloft is a daemon (a background program that owns the terminals, agents and plugins) and clients that draw them: the web
client, which the daemon serves, and the desktop app around it.

## Run it

Needs Rust (stable), Node 26 and pnpm 12, on macOS or Linux.

```sh
pnpm install                       # once
scripts/fetch-deno                 # once: the pinned Deno that runs plugins
pnpm -C client build               # the web client; the daemon embeds it at compile time
cargo run --release -p agentloft-daemon --bin agentloft-daemon
```

The daemon listens on `http://localhost:7433`, on this computer only until you say otherwise ([remote.md](remote.md)), and keeps
its data in the platform's data folder (`~/Library/Application Support/agentloft` on macOS, `~/.local/share/agentloft` on
Linux). An installed agentloft uses the same port and folder: to run both, use a throwaway folder, below.

In another terminal on the same computer:

```sh
cargo run --release -p aloft -- open
```

`aloft open` prints a sign-in link and, on macOS, opens it in the default browser (`--print` only prints). It works once, for
two minutes, in one browser. A browser that was signed in stays signed in.

## Without touching your real data

Give the daemon a throwaway data folder (mode 0700, a short path) and a free port:

```sh
mkdir -m 700 /tmp/al-try
AGENTLOFT_DATA_DIR=/tmp/al-try cargo run -p agentloft-daemon --bin agentloft-daemon -- --port 7450
AGENTLOFT_DATA_DIR=/tmp/al-try cargo run -p aloft -- open     # in another terminal
```

## The desktop app

```sh
cargo build -p agentloft-daemon -p aloft
pnpm -C desktop start
```

With no daemon running, its first launch asks how to start agentloft: at login (a launchd agent on macOS, a systemd user unit on
Linux) or only when the app opens. [desktop/README.md](../desktop/README.md) says how the app is built.

## Packages

- `scripts/build-release` makes the package a computer or a server installs, and `scripts/build-app` the Mac app with that
  package inside.
- [releasing.md](releasing.md) is how a release is made.

## Tests

[CLAUDE.md](../CLAUDE.md) lists every command under Commands: the test suites, the linters, the generated files and the
benchmark. The usual start is:

```sh
cargo test
pnpm -C client test
pnpm -C sdk test
```

## The README's pictures

They are taken from the running app over a made-up shop, with a stand-in for the agents. After `pnpm -C client build`,
`cargo build -p agentloft-daemon -p aloft -p stand-in-agent` and `node build.mjs` in `desktop/`:

```sh
pnpm -C client exec playwright test -c e2e/readme-pictures
```

It needs `cwebp` (Homebrew's `webp`). The plugins' cards in `docs/images/plugins/` are small copies of each plugin's
`card.png`, and `team.webp` is a copy of the Team plugin's `screenshot.png`.
