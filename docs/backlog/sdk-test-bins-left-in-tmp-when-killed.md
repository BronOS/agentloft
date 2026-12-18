---
worth: yes
where: sdk/test/bins.ts:28
added: 2026-12-18
---
# a killed `pnpm -C sdk test` leaves its copy of the binaries in `/tmp`

The SDK's tests run their own copies of the daemon's binaries, put in a fresh `agentloft-bins-*` folder under the temp
folder and removed in a `process.on('exit')` handler. A run that is killed (a timeout, a signal, the test guard)
never reaches it and leaves 115 to 280 MB each time. In Step 3.3's verification this filled a 16 GB `/tmp` and
showed up elsewhere as "store: disk I/O error".

To do: remove folders of this name older than the current run at start, as `desktop/e2e/fixture.ts` does for its
own, or link the binaries where the file system allows and copy only when it does not.
