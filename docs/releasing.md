# Releasing agentloft

The Linux packages are built by GitHub; the Mac's package and app only on the owner's Mac, because his Developer ID is in its keychain.

1. One version in `daemon/Cargo.toml` (and `Cargo.lock`), and `desktop/package.json`; commit, push `main`, then push the tag `v<x.y.z>`.
2. `.github/workflows/release.yml` builds the two Linux packages, checks them on seven systems each, and makes a draft release.
3. On the Mac, from the tag, in a clean checkout with an empty `target/dist` and `target/app`:
   - `pnpm install --frozen-lockfile && pnpm -C client build`
   - `export AGENTLOFT_SIGN="Developer ID Application: Oleg Bronzov (JKFNBCQ2QS)" AGENTLOFT_NOTARY=agentloft-notary`
   - `scripts/build-release`, then `scripts/check-release target/dist/agentloft-macos-aarch64.tar.gz`
   - the draft's Linux packages into `target/dist` (`gh release download v<x.y.z> --dir target/dist`): the app holds their checksums
   - `scripts/build-app` (Apple checks it, some minutes), then `scripts/check-app` on the app from the `.dmg`
   - the `.dmg`'s checksum: `shasum -a 256 <dmg> > <dmg>.sha256`
4. `gh release upload` the Mac's package, the `.dmg` and their checksums to the draft; the notes; publish it.
5. `scripts/render-cask <x.y.z> <the .dmg's sha256>` into `Casks/agentloft.rb` of `BronOS/homebrew-tap`.

`scripts/check-app --service` installs the login service: only on a Mac without a real agentloft, so nothing runs it now.
