---
worth: yes
added: 2026-12-24
---
# Installers for the desktop app, and its updates

The app installs the daemon here and on a server (ADR 0051), but nothing packs the app itself. An installer (dmg, deb or
AppImage) has to:

- put the unpacked release where a packed app looks for `aloft` and the daemon: beside its executable (`binaries` in
  `desktop/src/main/daemon.ts`);
- fill `resources/packages/` with the `.sha256` of all three platforms and its own platform's `.tar.gz`
  (`desktop/src/main/packages.ts`);
- have the release's version, since the app downloads from `releases/download/v<its version>/`.

With the app's updates comes a gap: a login service goes on running the version it was installed with. After an update
  the
app should install its own version here too, as it does on a server.

Also open: whether macOS lets a daemon run that was copied out of the app without Apple's signature.
