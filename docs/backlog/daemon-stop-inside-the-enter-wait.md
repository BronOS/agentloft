# A daemon stop inside a delivery's Enter wait loses the Enter

The gate marks a send delivered when its parts are queued; the Enter waits in the daemon's own input queue (up to 1 s
for the agent to read the paste, run 014's D64 fix). A daemon that stops in that window leaves the paste and typed line
in the agent's prompt, unsubmitted, after the send was reported delivered. The watchdog (`deliveryNotStarted`) does not
survive the restart, so the tab shows the agent's status with no note, and the next text may be pasted behind the
unsubmitted one.

Fix idea: keep the gate's "delivered, not started" mark across a restart (or settle the delivery only once its Enter
is written), so the restarted gate shows `deliveryNotStarted` and holds the queue.

Found: 2026-12-21, by reviewer-uma (round 4b, N1) in run 014.
