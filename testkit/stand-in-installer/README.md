# stand-in-installer

Plays the installers of Claude Code and Codex in agentloft's own tests, so that no test reaches a real one or the internet.
A test daemon is told to run it by the knob `installer` of `--plugin-test`: `{"program": "<a wrapper>", "url": "file://…"}`,
where the wrapper runs `install.sh <agent> <stand-in-agent> <state folder> <recorded texts>`, and `url` is what the daemon asks
in place of the maker's site (a file that is there: reachable).

It puts a program into `$HOME/.local/bin` of the test's own home: the stand-in agent behind a sign-in screen with a link, which
Enter passes. What it does is in `$HOME/.installer-mode`: `ok` (or no file), `wait` (until `$HOME/.installer-go` is there),
`silent` (ends well, installs nothing), `fails`, `killed` (exit 137), `lost` (into `~/opt/tools`), `broken` (the program does not
answer `--version`), `slow` (it takes 3 s to answer it),
`replaced` (it is another file by the time it fails that), `stubborn` (it never ends, and only a kill stops it). One that starts
while the one before it still runs leaves a line in `$HOME/.installer-overlap`.
