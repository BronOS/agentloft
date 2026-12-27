---
name: agentloft-files
description: Open a file for the person in agentloft, beside your terminal, at a line. Use when the person should read or edit a file themselves (a plan, a report, the code you ask about), or asks to see or open one.
---

# Files

You run in a terminal tab of agentloft. `aloft file open` opens a file in the person's window, in the editor or the
program they chose for its kind. It opens beside your tab and never takes the person's keyboard.

## Commands

- `aloft file open <path>`: a file, from the current folder: `aloft file open docs/plan.md`.
- `aloft file open <path>:<line>`: at that line: `aloft file open src/main.rs:120`.

It prints `{"file": 3, "path": "docs/plan.md"}`, or `{"terminal": 5, "path": "docs/plan.md"}` when the person's own
command shows such files. A file that is open already is brought up. Exit code 1 says why it was refused.

## What to know

- Open a file when the person should see it, once: not each file you read or change. For a page to look at, such as an
  HTML mock-up, use `aloft browser open`.
- The person can click a path in what you write, and it opens at its line. Write paths as `src/main.rs:120`, from the
  project's folder: often that is enough.
- They may edit the file while it is open, and it is saved as they type. Read it again before you change it. What you
  write to it shows in their editor by itself.
- A file outside the project is shown only after the person says yes to its folder: `open` then prints a second line,
  `{"waiting": …}`. Tell them it is waiting, and go on. Never shown: files in a hidden folder outside the project, and
  files directly in the home folder or in `/tmp`.
- You cannot see whether they read it. Ask them.
