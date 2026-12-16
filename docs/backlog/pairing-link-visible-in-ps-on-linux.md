---
worth: yes
where: aloft/src/lib.rs
added: 2026-12-16
---
# on Linux the pairing link can show in `ps` to other users

`aloft open` hands the link, secret included, to the system opener as a command-line argument (`/usr/bin/open <link>`
on macOS today; `xdg-open` on Linux later). On a shared Linux machine another user can read argv from `ps` for the
link's two minutes and redeem it first. macOS hides other users' argv by default, so 3.1 is not exposed. Fix in Step
3.6, with remote access: bind the redeem to the caller (the browser that `aloft` opened proves it is the same user, for
example a second secret passed only through the local socket), or hand the opener the link through a file or stdin.
Left over from Step 3.1 (T6).
