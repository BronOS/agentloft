---
worth: yes
added: 2026-12-24
---
# The desktop app on Linux as a package, notarised on a Mac, and an icon

The Mac app is packed and installed with Homebrew (ADR 0052). Left:

- Linux: a deb, an AppImage or an AUR package from the same `desktop/electron-builder.yml`.
- Apple's notarisation in the release job: since 0.8.0 the Mac's app is signed and notarised on the owner's Mac, by hand.
- The icon is provisional: the "al" mark of the welcome page.
- The cask is updated by hand after a release (`scripts/render-cask`). cc-cockpit's `publish-cask.yml` does it by
  itself, with a token for the tap.
