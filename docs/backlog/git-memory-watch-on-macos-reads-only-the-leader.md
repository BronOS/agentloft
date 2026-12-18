---
worth: yes
where: daemon/src/plugins/git.rs
added: 2026-12-18
---
# on macOS the memory watch of an install's `git` reads only the first process

Fetching a plugin runs `git` with a memory limit, so a repository built to inflate (a commit or tree of hundreds of
megabytes) cannot take the machine's memory. On Linux the limit is the kernel's (`RLIMIT_AS`, 1 GiB) and holds for
the children too. macOS has no such limit that works, so there the daemon watches the resident memory, but of the
group's leader only, while `unpack-objects` and `index-pack`, its children, do the inflating. A bomb goes unwatched
on a Mac.

Read in the code by the security review of Step 3.3; nothing ran on a Mac. To do: sum the resident memory of the
whole process group (`git` already runs in a group of its own), and measure it with the review's case, a commit
whose message is 400 MiB of one letter.
