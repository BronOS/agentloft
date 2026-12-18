---
worth: later
where: daemon/src/plugins/
added: 2026-12-18
---
# small findings the reviews of the plugin runtime left open

From the code review's second and third rounds of Step 3.3. None was rated above a nit, none was run; each is
kept so the next review does not find it again. Worth settles one by one, when the file is next touched.

- `supervisor.rs` (the stop task's guard): at the daemon's exit, a stop task the runtime drops midway logs "the stop
  failed; the backend was killed", which is misleading on an ordinary exit (low confidence).
- A plugin's log after an uninstall that deleted its data: a later note (a refused restart) creates the log file
  again.
- An update tells guests only of the views the new version still shows them, so a view the update dropped vanishes
  for a guest without a removal.
- `views/live.rs`: `current` is read before the views lock, so a run that ends and restarts in between can keep a
  stale handle.
- `index.rs` (`repo_key`): an explicit `:443` or a path in another letter case gives a different key for the same
  repository, so "an id stays bound to its first repo" can be passed by respelling the address.
- A plugin's settings save racing its uninstall can write a row for a removed plugin.
- `views/live.rs`: between a page's link being `Connecting` and the connect's entry among the calls in flight there
  is a gap in which a message from the page is answered "that page is gone".
- A project plugin turned on in a project while that project's removal waits for its backends is not stopped with
  them: it runs until its idle stop.
