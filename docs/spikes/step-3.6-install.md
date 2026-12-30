# Step 3.6, installing: the report

The desktop app installs agentloft on a Linux server over SSH, and updates it (`docs/design/019-install/`, ADR 0051).
Built and checked on Linux, 2026-12-24.

## What was built

- `aloft service install` puts an unpacked release in `<data>/versions/<version>/` first. `--restart` replaces a running
  daemon, waits for the new one to answer, removes the other versions, and goes back to the earlier one if it does not
  start. One install at a time.
- `aloft tunnel --needs N`: how an app finds out that a server's agentloft is too old for it.
- The server's command receives a package, checks it, installs it and goes on as the tunnel's end, over one `ssh`.
- The app's question, steps, failures and the notice about logout; the packages it carries or downloads.
- `VERSION` and the licence in a release; a `v*` tag makes a draft release.

## The review

One review of the whole change by another model (`gpt-6.2-sol`, high) made 9 findings. All were taken: two installs at
once could delete each other's version; an update that did not start left nothing running; old versions were removed
before the new daemon answered; wrong words after a drop; a server whose data folder only the shell knows; an answer
before the package was there; a copy or download that stands still; a damaged version kept; the logout notice lost by
Try again.

Repeating the end-to-end tests under load found one more: the answer to the page's call overtook the last step, so the
logout notice was not shown. The end now travels with the steps.

A second review, of the `sudo` password (the same model), made 6 findings; 5 were taken: an install's messages are believed
only once the whole package is sent, the password stays out of a shell's trace and of what an exported name would leak, a
very long paste no longer locks the page, a domain's user names work, and a failure of the setting itself is not called a
wrong password. Left: a connection that drops just as the setting is made may show the command once more, needlessly.

## What was checked

- **On virtual machines** with the official images, an ordinary account without `sudo`, the package of
  `scripts/build-release` and the app's own connection code, over this computer's network:

| | Install | Update | Goes on after logout |
|---|---|---|---|
| Ubuntu 22.04 | 2 to 5 s | yes | yes |
| Ubuntu 24.04 | 3 to 4 s | yes | yes |
| Debian 12 | 2 to 6 s | yes | yes |
| AlmaLinux 9 (SELinux on) | 2 to 4 s | yes | yes |
| CentOS Stream 9 and 10 (SELinux on) | 3 s | not tried | yes |
| Arch, with polkit as on Omarchy | yes | not tried | yes |
| Arch, bare cloud image (no polkit) | 2 s | not tried | yes, set with `sudo` |
| Amazon Linux 2023, EC2's (no polkit) | 2 to 6 s | not tried | yes, set with `sudo` |
| Ubuntu 24.04, minimal image (no polkit) | 8 s | yes | yes, set with `sudo` and its password |

- After a power cut, agentloft was running again without a sign-in on Ubuntu 24.04, CentOS Stream 9 and 10,
  Arch and Amazon Linux 2023.
- Where `sudo` wants a password (minimal Ubuntu 24.04, and 26.04 with its new `sudo`): a wrong one is asked for again,
  the right one keeps agentloft running after logout, and an account that may not use `sudo` gets the command.
- Also there: an update over a daemon started by hand, and, on Ubuntu 22.04 and 24.04, Debian and AlmaLinux, two
  updates at once, a damaged version, and a new version that does not start (the earlier one ran again after 3 s). On
  Ubuntu 22.04, an `XDG_DATA_HOME` that only the shell has.
- The desktop app itself against the minimal image (installed, notice shown, window open) and against a full disk.
- The first install on this computer, as `aloft service install` from a folder of its own, on AlmaLinux 9. Not from a
  packed app: there is none yet.
- `desktop/e2e/ssh.spec.ts` against this machine's own `sshd`, with a package that installs nothing here;
  `desktop/test/install.test.ts` runs the server's command with a real `sh`.

## The suites, on Linux

- `cargo test` 1800 passed, 3 ignored; clippy and fmt clean.
- Desktop: unit 115; e2e 60, 1 skipped.
- Client: unit 766; e2e in Chromium 348, 9 skipped, and in WebKit 210, 10 skipped.
- SDK 244, and 1 known gap (`docs/backlog/osc8-hyperlinks-not-in-snapshot.md`).

## Not checked

- A download from a real release, at that time. Up to 0.11.2 the app refused its own download (the windows' session lets no request
  out but to the daemon), and the test took the refusal for a pass. Mended in 0.11.3, with a test where the download must succeed.
- The `draft` job of the release workflow, which runs only for a tag.
- A real EC2 machine; only Amazon's own image, on this computer.
- ARM servers over SSH; a real network, where 53 MB takes longer.
- macOS: the app there, and a daemon copied out of it (Apple's signature).
