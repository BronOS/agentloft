---
worth: yes
added: 2026-12-24
---
# The desktop app on Linux as a package, notarised on a Mac, and an icon

The Mac app is packed and installed with Homebrew (ADR 0052). Left:

- Linux: a deb, an AppImage or an AUR package from the same `desktop/electron-builder.yml`.
- The check of a real install and update (`check-app --service`) runs nowhere since the Mac left the release job (0.9.0, `docs/releasing.md`).
- The icon is provisional: the "al" mark of the welcome page.
- The cask is updated by hand after a release (`scripts/render-cask`). cc-cockpit's `publish-cask.yml` does it by
  itself, with a token for the tap.
