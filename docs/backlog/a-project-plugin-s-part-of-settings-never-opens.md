---
worth: yes
where: client/src/settings/plugins/Section.tsx (useSettingsView), client/src/plugins/ViewHost.tsx (SettingsView)
added: 2026-12-29
---
# a project plugin's own part of Settings stays at "Opening the view…"

Settings › Test runtime (`scope: "project"`, a view with the host `settings`), opened from a project through the menu or by its address: "Its
own settings", "Drawn by the plugin.", "Opening the view…", and nothing more for 10 s. `plugin.list` with the project names the placement, but the
window's model has no such view. An app plugin's opens (Vault; `client/e2e/plugin-panels.spec.ts`). Found while testing the wheel over it, in
Chromium and WebKit; whether it ever worked was not looked up.
