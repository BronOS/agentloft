# An agent tab's default title is stored as the person's

When an agent tab starts without a title, `agents::start::open` stores the adapter's label ("Claude Code") as
`TerminalRecord.title`, the field that means "the title the person gave". Run 014 filters it out where plugins read it
(`host_agents` drops a record title equal to the adapter's current label), which covers today's readers. It misses two
cases: the adapter is uninstalled or renames its label while the tab lives (the stored default then passes as the
person's), and any future reader of `TerminalRecord.title`.

The clean fix is on the write side: leave the record's title `None` at start and let the tab show the label (or store
it as the program title). That changes what an agent tab shows: today the stored default wins over the CLI's own
OSC and hook titles, so tabs read "Claude Code"; without it they would show what the CLI sets. Decide that UX first.

Found: 2026-12-21, by security-chloe reading dev-felix's read-side fix in run 014.

Also (reviewer-uma, run 014 round 4, N17): a person who renames an opener-named tab to exactly the adapter's label still sees the opener's name; the same write-side flag fixes it.
