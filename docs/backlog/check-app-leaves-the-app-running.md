---
worth: yes
where: scripts/check-app:38
added: 2026-12-29
---
# check-app leaves the daemon and the app running

`scripts/check-app` on the owner's Mac said "good", and the daemon and the app it had started went on running after their data folder
was removed. Both are started as `own … &`, a shell function in the background, so `$!` is likely the function's subshell and not the
program: `kill` ends the subshell alone (from reading the script, not traced). Seen checking 0.5.0 from its `.dmg`; stopped by hand.
On CI nobody notices, since the machine is thrown away. A fix: `exec env …` in `own`, called only in the background, and a check at the
end that neither process is left.
