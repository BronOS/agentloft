---
worth: yes
added: 2026-12-15
---
# a huge terminal's snapshot can reach 69 MiB, and attaches are not rate-limited

QA's worst case (1000x1000, 2,000 lines, a new fg and bg colour on every cell, release build): a 69.09 MiB snapshot,
sent alone as an oversized frame, daemon RSS 454 MB. It is over tungstenite's default 64 MiB message limit, so a Rust
client on default settings (the bench, a future CLI) refuses it. A read guest that re-attaches in a loop is a CPU lever:
20 attaches of a 3.3 MiB snapshot cost 11.3 s of daemon CPU (debug build). Options: cap cols x rows, compress repeated
attributes in the snapshot, rate-limit attach per connection. Step 2 report, bet 1.
