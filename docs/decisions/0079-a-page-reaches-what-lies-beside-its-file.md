# 0079. A page reaches what lies beside its file

Status: accepted (2026-12-30; Oleg approved the design, `docs/design/023-markdown/`). Adds to ADRs 0055, 0056, 0058, 0060 and 0078.

## Context
A document shows pictures that lie near it, links to other files, and takes a pasted picture. ADR 0056 gives a page its one file
and nothing around it, so a page of documents would need a right to the whole project. Any opener may meet the same need, so none
of this knows Markdown.

## Decision
The page names a path as its file does: from the file's folder, or from the project's with a `/` in front. The window asks, the
daemon finds the file, and the page never learns a folder.

- **It comes with being the opener, not from a right in the manifest.** The person opened this file with it. It ends when they turn
  the plugin off in the project, though the pane keeps its opener. What changes the disk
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
  another would else leave it. The person's command and the system's app stay for a plugin that may open terminals: a link starts no
  command for another one, nor starts one again that ended.
- **A web address opens in agentloft's Browser** (`http` and `https` alone, without a name or password in it), one for one click, beside the
  file when the page asks for a split and there is room. A page can thereby send what it has to a server, in the address: once for a
  click, and in a page that the person then sees.
- **A link goes at once only when the window knows that the click was made in that very page; else core asks.** That the page has the
  keys while the browser speaks of an act is no sign of it: the act may be typing in a terminal, a press on a tab or on core's own
  button, or a click in another page, and a page can take the keys for a moment or say that it has them. Nothing a page says about itself
  counts.
  - Chrome and the desktop app: the browser marks each message of a page with whether the person acted in that page
    (`includeUserActivation`), by mouse, key or finger. A page cannot make the mark up. A page that does not ask for it is asked about.
  - Safari has no such mark. There the window goes by the frame the browser shows as pressed (`:active`), else by what is left when no
    other page and nothing of the window's can have had the act. So it asks after a key typed in a page within 5 s of the click on its tab,
    or when the person did something in the window itself since their press in the page, or while the pointer is over another page,
    or went over one since the page got the keys; when the pointer went over another page, or the keys to one, since the press in this one;
    after a press shorter than about 8 ms where
    the keys were in another page; and after a tap that the browser does not mark. Firefox goes by the same rule and is not tried.
  - The question is core's notice, with the plugin's name and the address, or the path: the link as the page wrote it, after the folder of its
    file (`docs/../x.md`), since only the daemon says where a path leads. The person's Open on it is the act. Two that differ
    never look the same: a sign that is not seen, white space out of place, or a sign that is only another way to write one (the Kelvin
    sign), is shown as its number or as `␣`. A long one shows its site, or its file's name
    and folder, and the whole on a press. Signs that merely look alike (letters of two scripts, a hyphen and a dash, two slashes) are not
    told apart. After a no,
    the page hears `cancelled`. A plugin has three such questions in 10 s, as many as the daemon lets one ask for without a click, then
    `limited`; the same link asked for again joins the question that is there.
  - What the person reads is what their click opens, also when the page's file was moved meanwhile. When that file is in an allowed
    folder, nothing opens then, and they are told. An open question never becomes another one, and its page cannot take it back: it
    ends with their answer or with the page. One of a plugin is on show at a time; the newest waits for its answer, and one that waited
    before it is a no (`cancelled`). The yes takes no click in the first second after the card came or moved. So it is for every question of
    that card, also those of a plugin's backend (`openUrl`, a copy, a file), and the first second also for making a file and for saving a picture.
- **One act is good for one link or one picture**, and for none when the page asked for a link in the browser (`open`) with it. A press or a
  key is one act with its end: Chromium and WebKit 27.2 say nothing new as the button or the key goes up (measured on 2026-12-30). A
  message to the page's own backend does not count: what a backend does for a click is what the plugin was approved for (ADR 0063).
- **A file is made for a link to none** (`files.make`) after core asked the person with its path, spelled so that no other looks like it: empty, in a folder of the project
  that is there, and only when nothing has the name, also not a link to nothing. The yes is to that path: when a link on the way leads
  elsewhere by then, or somebody else took the name, nothing is made and nothing opens: the person is told why, and may click again.
  Nor is anything made once the window was told that it took too long. The click on "Make it" is also the act for the system's app, when such
  files open there: the question stays until the file is made and there, with no way to leave it, and the desktop app takes the click for 5 s. What opens is the file at that path. Nothing is ever taken away again: when somebody moves the
  folder in the moment the file is made, an empty file stays in it, since by then the file may be theirs.
  The page hears "not there" whether one
  can be made or not.
- **A pasted picture goes into `images/` beside the file** (`files.addPicture`). Core says so: the page gives the bytes and a wish for a
  name, never a place. The bytes must be a picture, SVG is not taken (it is text that can hold a script), the ending is that of what
  they are, and a name that is taken gets a number. `images` may be a link, by any path that the file system follows, to a folder of the project: the rule by which the page is shown
  what is in it. When `images` itself is
  taken by something else meanwhile, nothing is saved beside it, and when it is a link that is turned while the bytes are written,
  the picture goes to where it leads then. Without an act of the person's, known as for a link,
  core asks first, and after a no that page's other
  pictures are refused until the person pastes one.
- **Making and adding are for a file of the project**, not for one in an allowed folder: that folder was allowed for this file. For a
  plugin that is not agentloft's own the names that can make something run are refused, `.git` for every plugin.
- **What may be done is asked again right before it is done**: after each wait (a place among the others, the disk) the pane, its file, its
  plugin, its opener's right and the folders the person allows are read anew, and nothing is waited for between that and the effect. So it is
  before a command starts for a link, which may wait for the one before it to end and has its program looked for first, and for each piece of a picture that is sent.
- **Only a window of the person's asks**: no guest, no agent, no plugin's backend, and not the local shell, which a program of an
  agent's can be (as in ADR 0070). Near a file that a plugin keeps itself is nothing.
- **⌘B may be the page's** while its text is typed in, for an opener with `write`. Only this key, from core's list and never one a
  plugin names, and not when the person gave it to a command themselves.
- **A page keeps a small value for the next one** (`keep`, `kept`): up to 1 KiB of JSON, in this window's memory, for the pane and the
  file it shows now. A page is loaded anew at every reconnect and has no storage, so the way it shows the file would be lost.
- **The editor for a page of prose** (`editor.js`): `lineNumbers: false` leaves the numbers out, and `notesIn` says where the person's
  notes are, never what they say, for a block that the page draws in place of lines. Their numbers stand beside the block.

## Alternatives
- **A right to read the project's files**: the approval would say "reads your project" for a page that shows a picture, and the
  plugin would have all of it.
- **`files.open`, `files.read` and `files.upload` as they are**: the first needs a right and refuses allowed folders, the second is for a file
  that is open, and the third lets a page choose the place, `.vscode/` too.
- **Refuse a link in doubt**: an honest click would do nothing, and the person would not learn why. The first version did so, for half a
  second to 5 s after the keys came to a page, and still took a press made elsewhere for one in the page.
- **The page gets the folder's address and loads from it**, as the Browser does: it could then read everything there, not pictures only.
- **Words for each refusal**: they would tell a page what lies outside the project.

## Consequences
A page can learn which names exist in the project and the allowed folders, `.env` included: up to 200 at a time, ten times at once
and then twice a second for a pane. It never learns what is in them, but for pictures. A plugin that also has a right to the net could pass both on. That is more
than ADR 0056's one file, and it is the price of a link that shows it leads nowhere.

A bad plugin that opens `.md` gains by a click on its page, on whatever it drew there, one other file of the kinds it names, and may
change it when its opener has `write`. A plugin whose opener has only `*` gains nothing.

A file called `.svg` is given out whatever is in it. What is given out of an allowed folder, a picture or the open file's own bytes,
ends when the person takes that folder back, also in the middle, and so does a picture of the project for a file in that folder.
Every picture ends when the plugin is turned off.

Known limits: between the last look and the effect lie some microseconds. A program of the person's own that hits them can have a
picture land where the link `images` led a moment before, or put another file at the path of the one that was just made, which then opens
as any followed link does. Nothing is written over by it. And a pasted picture whose bytes have all come is saved, as a save is, also
when its page is loaded anew in that moment: it is then in `images/` with no link to it.
