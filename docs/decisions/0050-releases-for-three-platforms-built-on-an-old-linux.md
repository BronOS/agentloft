# 0050. Releases for three platforms, the Linux ones built in an old Linux

Status: accepted (2026-12-24, Step 3.6; Oleg). Extends ADR 0026 (the pinned Deno).

## Context
Installing agentloft on a server needs builds that start there. A Linux program needs a C library (glibc) at least as new
as the features of the one it was built with. The daemon built on the developer's Arch did not start on Ubuntu 22.04,
Debian 12 or AlmaLinux 9.

## Decision
- **Three platforms**: Linux on x86_64, Linux on aarch64, macOS on Apple silicon. No Intel Mac (Oleg: "we are not going
  to support intel mac"): its Deno pin is gone.
- **Linux releases are built in AlmaLinux 8** (glibc 2.28), by the same script here and on GitHub. The build fails when
  a program in it needs a newer glibc.
- **One package**: a folder with the daemon, `aloft`, the pinned Deno and the bundled plugins, laid out as the daemon
  looks for them. About 53 MB packed.
- **Each package is started on old and new systems** before it is kept.
- **The job publishes nothing.** Where people get releases from is decided with the install over SSH.

## Alternatives
- **A static build with musl** (not tried): Deno needs glibc anyway.
- **Building on GitHub's `ubuntu-22.04`** (not chosen): leaves AlmaLinux 9 out, and cannot be repeated here.

## Consequences
Alpine and other systems without glibc are not supported. AlmaLinux 8 has updates until 2029.
