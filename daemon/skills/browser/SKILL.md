---
name: agentloft-browser
description: Show the person a web page, a local HTML file (a design mock-up, a report, a chart) or a local dev server in agentloft's Browser, beside your terminal. Use when the person should look at something visual instead of reading about it, or asks to see a page.
---

# The Browser

You run in a terminal tab of agentloft. `aloft browser` shows a page in the person's window. It opens beside your tab
and never takes the person's keyboard: while they type in the panel it goes to, it only marks its tab as new.

## Commands

- `aloft browser open <file>`: a local file, from the current folder: `aloft browser open mockup/index.html`. The
  files its page uses (CSS, scripts, images, other pages) load too.
- `aloft browser open <address>`: a web site or a server on this computer: `https://example.com`, `localhost:5173`.
- `aloft browser reload [<page>]`: loads it again, after you changed the file.
- `aloft browser url [<page>]`: one line of JSON: the page, its address, title and state. `loaded`: a window
  shows it, an error page of the site's own included. `waiting`: not shown yet; no window has it in sight, or the site
  forbids being shown inside another page and the person is offered a new tab. `asksFolder`: waits for the person.
  `failed`: says why.
- `aloft browser close [<page>]`: closes it.

`open` prints `{"page": 3, "address": "mockup/index.html"}`. Your next `open` shows in the same page; add `--new` for
another one beside it (a project holds 16). Without a page number, the others mean your last page. The person chose
where pages open; use `--tab`, `--panel` or `--overlay` only when they ask for one. Exit code 1 says why it was refused.

## What to know

- Put a mock-up in the project. A file outside it is shown only after the person says yes to its folder: `open` then
  prints a second line, `{"waiting": …}`. Tell them it is waiting, and go on. Never shown: a file whose name
  starts with a dot (`.env`), anything in `.git`, a hidden folder outside the project, and files directly in the home
  folder or in `/tmp`. Copy such a page to a folder of its own.
- A file's page loads nothing from the internet: put its scripts, styles, fonts and images beside it.
- Start a dev server first, in the background. When nothing answers yet, the page says so and loads by itself once it
  does.
- You cannot see the page, only its address, title and state. Ask the person what they think of it; never claim that
  it looks right.
- Open a page when it helps the person, once: after a change, `reload` it instead of opening it again.
