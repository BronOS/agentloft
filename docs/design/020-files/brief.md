# Brief: files

Agreed with Oleg on 2026-12-25, in conversation. Not a design: what and why, never how. The mock-up
(`docs/ux/screens/files.html`) was approved the same day.

## Problem

agentloft cannot open a file. The plugins to come (PDF, Markdown, languages, Git, CSV) all start from one: without a
common way to open it, each would bring its own. In cc-cockpit the "open with" rules lived in the Files plugin, so only
a click in the tree followed them. Oleg: the foundation is not closed until this is in it.

## Goals

**Opening a file is core's.** Anything asks core to open one: the tree, a path in a terminal, an agent's command, another
plugin. Core picks who opens it.
- An opener is a plugin's view, the default editor, a command of the person's (`nvim {file}`, in a terminal), or the
  system's app for the file.
- A plugin declares the file types it opens. The person can add their own for any type.
- An association also says where it opens: a tab or an overlay. The global default, for a type nobody claimed, has both
  too: which opener, and where.
- **The latest wins.** A plugin installed takes its types over, the person's own choice included; a choice the person
  makes after that wins again. The order is kept: when the latest is removed or uninstalled, the one before it is back.
- Only a new install takes over, never an update. The approval says which types it takes and from what, and the person can
  untick that and still install. A plugin that is off in a project does not count there.
- "Open with…" opens a file once with another opener, or from now on. One file can have several views.

**Files, a bundled plugin (D-3), on in every project.** A tree of the project folder in a panel, left at first.
- It follows changes on disk. What git ignores is dimmed, and can be hidden; `.git` is never shown. A filter by path.
- New file and New folder are buttons on top, and make it in the chosen folder. On a right click: Open, Open with…, New
  file, New folder, Rename, Move to Trash, Copy path, Reveal in Finder.
- Reveal in Finder is Show in file manager on Linux: it opens the system's own one (Files, Dolphin, Thunar) with the file
  chosen, or at least its folder.
- One click shows the file in the one preview tab, which the next click replaces. A double click, or the first edit,
  keeps the tab.

**The default editor, bundled.** It opens every text file no other plugin claimed.
- Colours for the common languages without a plugin, search and replace, undo, line numbers, go to line.
- It saves by itself after a pause and on leaving, and on Cmd+S. A change on disk shows at once; when both changed,
  nothing is overwritten: both versions are shown and the person chooses.
- A very large file opens read-only. A picture has a simple view. A file that is not text shows its name and size, and
  offers the system's app.

**From the start too:** a path in a terminal opens on a click (`src/app.ts:42`, at that line), and an `aloft` command lets
an agent show a file.

**Upload and download, from day one** (Oleg, on the mock-up: a daemon elsewhere needs them). ADR 0014 decided the routes;
Files is the first to use them.
- When the daemon is on another computer: Download for a file, a folder as a `.zip`; Upload for files or a folder, into
  the chosen folder. They take the place of Reveal in Finder and the system's app, which are not there.
- Files dropped on the tree go into the folder under the pointer, on the person's own computer too (copied).
- Files dropped on a terminal: its program gets their paths, after an upload when the daemon is elsewhere.
- A taken name is asked about: keep both, replace or skip. Progress is shown, and it can be cancelled; nothing half done
  is left.
- In a web browser on the daemon's own computer both are there too: a browser has no Reveal in Finder.

**A plugin's three ways to work with files:**
1. a view of its own (PDF, pictures, CSV);
2. a view of its own with our editor inside, as a building block (Oleg's wish: Markdown seen and edited as in Obsidian);
3. an addition to the shared editor (JS/TS, PHP, Go, Rust, Git's changed lines).

Saving, with its conflicts, is core's in all three. Now: the associations and the building block. The additions to the
shared editor are designed with the first language plugin, but nothing built now may shut them out.

## Rules to keep

- A command gets the path as one argument of its own, never through a shell.
- A view gets the one file it was opened for, not the project, unless its plugin has that right.
- Files outside the project follow the Browser's rule (ADR 0043): asked for once, only the person says yes.
- cc-cockpit's: a save compares with what was last read, so an agent's change is never lost.

## Non-goals of the first version

- Git marks and diffs (the Git plugin), language servers, find in all files, several files in one
  editor, several chosen files in the tree.
- The PDF and Markdown plugins themselves. Markdown is meant to be the first one built on this.
- Guests: they see no files.
