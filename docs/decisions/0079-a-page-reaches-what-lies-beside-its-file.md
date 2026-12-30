# 0079. A page reaches what lies beside its file

Status: accepted (2026-12-30; Oleg approved the design, `docs/design/023-markdown/`). Adds to ADRs 0055, 0056, 0058, 0060 and 0078.

## Context
A document shows pictures that lie near it, links to other files, and takes a pasted picture. ADR 0056 gives a page its one file
and nothing around it, so a page of documents would need a right to the whole project. Any opener may meet the same need, so none
of this knows Markdown.

## Decision
The page names a path as its file does: from the file's folder, or from the project's with a `/` in front. The window asks, the
daemon finds the file, and the page never learns a folder.

- **It comes with being the opener, not from a right in the manifest.** The person opened this file with it. What changes the disk
  (making a file, saving a picture) needs the opener's `write`, as a save does.
- **One function finds every path** (`daemon/src/files/beside.rs`). `..` is taken away as text, so `link/../x` is `x`, and a path that
  climbs out of the folder the file is opened through (the project, or the folder the person allowed) is refused, also when it comes
  in again: what is found would tell the names of the folders above. Then the links on the disk are followed, and the file at the end must lie in
  the project or in a folder the person allowed. No folder is asked about, nothing is asked of an automounter, and only
  regular files count.
- **"Not there" and "not allowed" are one answer**, and for a picture so are "no picture" and "too big".
- **A picture is one by its bytes**: PNG, JPEG, GIF, WebP or AVIF by the first of them, SVG by the name of the file itself, at most
  20 MiB. An `x.png` that is a link to `.env` is therefore none.
- **A followed link opens in what the person has for the file's kind** (`files.follow`), which may be the page's own plugin, with no
  right to the project's files: only for a kind that its manifest names by an ending or a whole name (`.md`), one file for one
  click. Never by `*`, and never a file that can make something run, wherever in its path that name is (`.envrc`, `.git`,
  `.claude`). The name that counts is that of the file itself: an `x.md` that is a link to `.env` is `.env`. Else the next opener
  is taken. Oleg decided this on 2026-12-30: the person sees the kinds when they approve the plugin, and a link from one document to
  another would else leave it. The person's command and the system's app stay for a plugin that may open terminals.
- **A web address opens in agentloft's Browser** (`http` and `https` alone, without a name or password in it), one for one click, beside the
  file when the page asks for a split and there is room. A page can thereby send what it has to a server, in the address: once for a
  click, and in a page that the person then sees.
- **The click is one made in that page.** The click on a tab, the Tab key or the answer in a dialog that gave the page the keys is not,
  though the browser speaks of it for 5 s: the window uses it up, at once or half a second later. One act is good for one link or one
  picture, and for none when the page asked for a link in the browser (`open`) with it. A message to the page's own backend does not count:
  what a backend does for a click is what the plugin was approved for (ADR 0063).
- **A file is made for a link to none** (`files.make`) after core asked the person with its path: empty, in a folder of the project
  that is there, and only when nothing has the name, also not a link to nothing. The yes is to that path: when a link on the way leads
  elsewhere by then, nothing is made. The page hears "not there" whether one
  can be made or not.
- **A pasted picture goes into `images/` beside the file** (`files.addPicture`). Core says so: the page gives the bytes and a wish for a
  name, never a place. The bytes must be a picture, SVG is not taken (it is text that can hold a script), the ending is that of what
  they are, and a name that is taken gets a number. Without an act of the person's core asks first, and after a no that page's other
  pictures are refused until the person pastes one.
- **Making and adding are for a file of the project**, not for one in an allowed folder: that folder was allowed for this file. For a
  plugin that is not agentloft's own the names that can make something run are refused, `.git` for every plugin.
- **Only a window of the person's asks**: no guest, no agent, no plugin's backend, and not the local shell, which a program of an
  agent's can be (as in ADR 0070). Near a file that a plugin keeps itself is nothing.
- **⌘B may be the page's** while its text is typed in, for an opener with `write`. Only this key, from core's list and never one a
  plugin names, and not when the person gave it to a command themselves.

## Alternatives
- **A right to read the project's files**: the approval would say "reads your project" for a page that shows a picture, and the
  plugin would have all of it.
- **`files.open`, `files.read` and `files.upload` as they are**: the first needs a right and refuses allowed folders, the second is for a file
  that is open, and the third lets a page choose the place, `.vscode/` too.
- **The page gets the folder's address and loads from it**, as the Browser does: it could then read everything there, not pictures only.
- **Words for each refusal**: they would tell a page what lies outside the project.

## Consequences
A page can learn which names exist in the project and the allowed folders, `.env` included: up to 200 at a time, ten times at once
and then twice a second for a pane. It never learns what is in them, but for pictures. A plugin that also has a right to the net could pass both on. That is more
than ADR 0056's one file, and it is the price of a link that shows it leads nowhere.

A bad plugin that opens `.md` gains by a click on its page, on whatever it drew there, one other file of the kinds it names, and may
change it when its opener has `write`. A plugin whose opener has only `*` gains nothing.

A file called `.svg` is given out whatever is in it. What is given out for a picture in an allowed folder ends when the person takes that folder back.
