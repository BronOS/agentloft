# 0078. A person's own keys for the app's commands

Status: accepted (2026-12-30; the owner approved the mock-up, `docs/ux/screens/shortcuts.html`). Adds to ADR 0047.

## Context
The app's commands had the keys of one of three schemes, all or nothing. Only an entry of the New tab menu and a plugin's command took a key
of the person's own. Somebody else may want another key, or have a window manager that takes one first.

## Decision
A client keeps `commandKeys` beside its scheme: for a command, a key, or `null` for none. One not named has its scheme's.

- **One place resolves them** (`sdk/src/keymap.ts`): the window, the terminal, menus, plugins' pages and the desktop app's menu all read it.
- **An own key is the only one the command has**, in the app and in a browser. One that browser keeps is none there.
- **It wins over the scheme's keys.** A command whose scheme's key was given away has none for as long as that lasts, and nothing is written
  of it; taking another command's own key leaves that one with `null`. The page asks before either.
- **The app's commands still win** over the New tab menu's entries and plugins' commands; the page says whose key goes.
- **Kept as an entry's shortcut is**: by the key's place, its ⌘ the scheme's main key. So it stays through a change of scheme.
- **The four arrows change as one, and so do projects 1 to 9**: the person picks the keys held.
- **Refused**: a key without Ctrl, Alt or ⌘; Ctrl+C, D and Z; on a Mac ⌘H, ⌘M and ⌘Q. The overlays' key stays the quick terminal entry's.

## Alternatives
- A scheme of the person's own, copied from another: a later version's new commands would have no key in it.
- Refusing a key in use: the person has to find the other command and clear it first.

## Consequences
Nothing says which keys the system or a window manager takes: such a key never reaches the page, not even to be recorded.
