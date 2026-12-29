# 0070. A file a plugin keeps itself opens as any other

Status: accepted (2026-12-29; Oleg chose it for Vault). Adds to ADRs 0055, 0056, 0058 and 0061.

## Context
Vault keeps files (a key, a certificate) sealed. The person wants to open one with what they chose for its kind, and change it.
Everything about an open file went by its path on the disk. A readable copy there, even for a moment, is what Vault is for
avoiding.

## Decision
A pane may show a file that a plugin keeps. In place of a path it has an address, `plugin://<plugin>/<key>/<within>/<name>`, which
core builds from what the plugin's backend says of the file. The backend gives the bytes and takes the changes
(`ctx.files.provideOwn`); `ctx.files.openOwn(key)` opens one, as `open` does: one file for one click.

- No path of a project begins like the address, and the one function that finds a pane's file on the disk refuses it. What nobody
  thought of therefore fails, and does not read something else.
- The bytes are in the daemon's memory on their way, and in no file, log or store of agentloft's; the store has the address, as it has every open file's path. The browser keeps no draft of
  unsaved text: the window says that it has the only copy. A crash can lose what was typed in the last second.
- Only a signed-in window opens, reads, saves or downloads one. Not an agent, and not the local shell, which a program of an
  agent's can be; nor does either choose what opens one. Another plugin cannot ask for one: only the plugin that keeps it.
- Only views open it. A command or the system's app would need it on the disk.
- It has no notes for an agent. Its content goes to the plugin that opens it, as every file's does.
- A save goes over the version it was typed on; the plugin decides that, in one step. Texts up to 512 KiB can be changed, files up
  to 16 MiB open.
- What a backend says when it refuses is not shown: only its reason counts.

## Alternatives
- A copy in a private temporary folder: it is on the disk, in backups, and stays there after a crash.
- A page of the plugin's own: then Vault needs an editor, a PDF view and the rest, and the person's choices count for nothing.
- A field on the open file beside the path: each place that uses the path would have to look at the field too, and one that forgot
  would read the disk.

## Consequences
A plugin needs no right for it: it shows what is its own, after a click. The bar names the plugin, so that no file can pass for one of
the project's.

This does not stop a program that is out to get a file. One at the local shell can sign itself in as a window (`aloft open`, ADR
0021) or approve a plugin that opens the kind, as it can for everything else in agentloft. No text may promise more than that.

A program at the local shell learns the address, and with it the file's name, from the list of open files, as it does every open
file's. Opening one in another app (a temporary copy and its end) is not decided here.
