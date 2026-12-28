# 0062. A command in the + menu is a line for the person's login shell

Status: accepted (2026-12-28; Oleg asked for it: his alias did not run from the menu).

## Context
A command of the + menu, and "Command…", was split into words and started without a shell, as everything the daemon
starts. An alias or a function exists only inside the person's shell, so `buu` was "not found", and `a && b` could not
be written at all.

## Decision
What the person writes there is a line (`Launch::Line`), run as `<their shell> -l -i -c <line>`: a login shell that
also reads what an interactive one reads (`.zshrc`), where aliases are. An entry stored as words by an earlier version
means the same words, and becomes a line when it is opened or saved.

Everything else keeps its argv and never meets a shell: agents, plugins, `aloft overlay -- …`, and the command that
opens a file, whose path is text the person did not write.

The window shows the line, not the shell around it. A guest sees a name only: the line's first word when it is plainly
a program, else "command", since a line may begin with `TOKEN=…`.

## Alternatives
- Typing the line into a shell tab: the exit code, "close when it ends" and Run again would be lost.
- A login shell without `-i`: zsh does not read `.zshrc` then, so no aliases.

## Consequences
A command starts as slowly as the person's shell does, and prints what their settings print. `$`, `*`, `~`, `;` and `|`
mean what they mean at the prompt.
