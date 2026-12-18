---
worth: later
where: daemon/src/plugins/views/live.rs:369
added: 2026-12-18
---
# a page attached while its backend stops can be told to the next run twice

A page attached while its backend is stopping starts a `view.connect`. The supervisor waits for the stop and starts
a new run to answer it. Meanwhile the old run's end resets the instance's link to none. The new run's ready then
connects the page again, so the backend gets two `view.connect` for one instance. A backend that keys its pages by
instance sees a duplicate; nothing breaks, but the page's state is set up twice. The fix needs the link to know
which run answered its connect: record the run (its `Subs`) on a connected link, and have a run's end reset only
links of that run. From the review of Step 3.3 (the views nits).
