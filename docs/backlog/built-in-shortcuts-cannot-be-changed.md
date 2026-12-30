---
worth: later
where: sdk/src/commands.ts, sdk/src/keymap.ts, client/src/settings/Keyboard.tsx
added: 2026-12-30
---
# a person cannot change one of agentloft's own shortcuts

Settings › Keyboard offers three whole schemes and nothing finer. Only an entry of the New tab menu and a plugin's
command take a key of the person's own. Raised by the owner, 2026-12-30, about moving a pane (⌥⇧⌘ and an arrow): it
works for him, but someone else may want another key, or have a window manager that takes this one first.

What there is to build on: the field that records a chord and says what it clashes with (`ShortcutField.tsx`), and
`pluginKeys` in the client's own settings, kept per device as these would be. The menu, the hints in menus and the
desktop app's menu read the keys from the scheme (`keymap.ts`), so they have to read the person's own first.

To decide, with a mock-up: whether a command can have no key; what a clash with an entry's or a plugin's key does (core
wins today); the browser's stand-in keys; whether the four arrows, and projects 1 to 9, change as one; what a change of
scheme does to them; and the way back to the default.
