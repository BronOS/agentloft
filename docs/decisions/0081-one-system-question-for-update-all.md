# 0081. One system question for all plugins of one Update all

Status: accepted (2026-12-31; Oleg decided it after he saw the dialog). Adds to ADRs 0023 and 0030.

## Context
In the desktop app every approval of a plugin needs the system's own dialog, worded by main (ADRs 0023, 0030). Settings › Plugins now
updates all plugins at once, which was one dialog after another, one for each. The page may still not widen
anything by itself, so the one question must show as much as those did, and its yes must be worth no more.

## Decision
The app asks once. Main decides and keeps the yes; the daemon and the protocol stay as they are, and it still gets one
single-use approval for each plugin, for one stage and one manifest.

- **Main reads, the page names.** While an update is staged the page names its stage (`seeUpdate`), and main reads it from the
  daemon and remembers it for that window. The daemon keeps eight stages, so they are not all there at once when the question comes.
- **The question** (`confirmUpdates`) has every plugin with its id, its old and its new version, and every permission that is new,
  whole, in the approval's words, with the daemon's warning beside it. Those that ask for nothing new are said to be so.
- **No two things look alike in it.** A name is the plugin's own, so its id stands beside it. What cannot be seen is written out
  (`\u{202e}`), also a second space in a row; in a program, a path or a site so is all that is not ASCII.
- **Nothing is cut or left out.** What is too long for one dialog, its headings and empty lines counted, is asked in several, however
  many plugins there are, and nothing is updated before the last yes. One no is a no to all.
- **Some are not asked about with others**: an update that has a choice in it (an older version, kept data of another source, file
  kinds it takes over), one that is not from the plugin's own repository, one of a plugin that was taken off meanwhile, and one too
  long for a dialog of its own. The person uses its own Update… button. In a browser, where main does not ask, the page itself
  leaves out those with a choice in them and those taken off.
- **The yes** (`approveUpdate`) is that window's, for five minutes, until the window closes or shows another page. Before each approval
  main reads the stage again: all the daemon says of it but the stage's id must be what was shown (commit, manifest, permissions,
  installed version). Each is good once, in main's order, which is the one shown and not the one the page named them in; one may be
  passed over, and is then gone. Anything else (another plugin, a changed one, one that cannot be read, twice, two at once, another
  order, too late) gets nothing and ends the whole yes.
- **What the page gets is an approval as any other** (ADR 0023): good once, for one stage and manifest, for 30 seconds. None is
  given that would last longer than the yes, so in the last 30 seconds of its five minutes nothing more is approved. Like a single
  update's it is not bound to the window that got it (`docs/backlog/an-approval-is-not-bound-to-its-window.md`).
- **All else is as it was**: a single update (its dialog now has the daemon's warnings too), every other widening, and a window
  on another computer's daemon, which has none of the three verbs. An app older than the page has not got them either, and asks about each plugin.

## Alternatives
- An approval in the daemon for a list of stages: a change of the protocol, and all stages would have to be open at once.
- One approval for "any update", for a time: the page could then update to what nobody was shown.
- A list cut at a length, "and 4 more": it hides what is asked for.

## Consequences
A yes to all is one press for much text; so the dialog puts the plugins that ask for more first. Main compares by all that the daemon
says, so a new field in `Staged` that changes from one fetch to the next would end the yes: the update then fails, and never the check.
With very many updates the five minutes may end before the last: those stay as they are, and Update all asks about them again.
