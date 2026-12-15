# Step 2: the walking skeleton, four spike reports

Built and checked on 2026-12-15 (team run 009). Each bet from foundations §8, Step 2: what was tested, the numbers, what
is still open, and the proposal. Recommendation: **go for Step 3 with no change to a foundation decision**; the open
items below become Step 3 tasks.

CI: Linux is green on the whole suite, bench included (run 49628100654). The macOS job never got a GitHub-hosted Mac
on any push today (it gave up after 15 minutes each time), so macOS was run locally instead: fmt, clippy, every cargo
test, the SDK suite and the bench pass on this Mac. Getting the macOS job to run is an account setting (runner minutes
or spending limit), not code.

## 1. Terminal fidelity: pass, with named gaps

**Bet:** snapshots of the daemon's Rust grid, redrawn by xterm.js, equal the live output.

**How it was tested:** each recorded fixture is cut at every chunk boundary and at 200 random byte offsets; at each cut
a fresh xterm.js draws the daemon's snapshot plus the rest of the output, and its screen, scrollback, modes and cursor
are compared with an xterm.js that saw the whole stream. Pinned: `@xterm/headless` 6.0.0 with `addon-unicode11` 0.9.0.

**Numbers (cuts passing, `alacritty_terminal` grid):**

| Fixture | Passing cuts |
|---|---|
| Claude Code (100x30, inline UI, truecolour, bracketed paste, focus, its queries) | 6,723 / 6,723 (every byte) |
| vim | 225 / 225 |
| htop | 224 / 224 |
| less (alternate screen, search, scroll back) | 223 / 224 (one known gap) |
| colours, modes, wide characters (CJK, emoji), scrollback (1,300 lines), edges, alt | all pass |
| Programs never used for tuning: `man ls`, macOS `top`, vim with splits and mouse | 422/422, 410/410, 413/413 |

The `vt100` crate was tried beside it and lost (vim 21/225, colours 172/719): it counts VS16 emoji as two cells and has
no DEC charsets, strike or underline styles. **`alacritty_terminal` is the grid.**

Claude Code 2.1.347 draws inline: it no longer uses the alternate screen or mouse tracking, so the alternate screen is
covered by vim, less, htop and the hand-written `alt` fixture. The fixture was recorded without user settings and
scrubbed (no personal data, checked by hand and by review).

**Known gaps (each tested and written down, none blocks Step 3):**
- Tab stops are one set for both screens and are not re-spaced on resize; xterm.js keeps one per screen.
- OSC 8 hyperlinks are not carried by the snapshot.
- Emoji newer than Unicode 11 are one cell in xterm.js and two in the grid.
- On resize, the screen behind the alternate one is cut, not reflowed.
- Blink, overline and SGR 1016 (pixel mouse) are not kept; one `less` wrap flag differs.

**Step 3 item: snapshot size.** The worst case (1000x1000, a new colour on every cell) is a 69 MiB snapshot and 454 MB
daemon memory; it arrives in 1.3 s, but a Rust client with default settings refuses frames over 64 MiB. A read guest
that re-attaches in a loop is a CPU lever: 20 attaches of a 3.3 MiB snapshot cost 11.3 s of daemon CPU (debug build). Proposal: cap the terminal size or
compress repeated attributes, and rate-limit attaches.

## 2. Typing in the desktop window (Tauri, WKWebView): pass

**Bet:** IME, dead keys, Cmd shortcuts and latency are close to Terminal.app.

**Latency** (a robot typist sends 500 real key events into `cat` at 15 a second; time from key event to the echo drawn
on screen; budget: slowest 1 in 100 under 30 ms):

| Run | p50 | p99 | max |
|---|---|---|---|
| Quiet Mac, final build | 10 ms | **11 ms** | 11 ms |
| Earlier runs while other builds ran | 4-12 ms | 22-29 ms | 22-41 ms |

All 500 keys arrived, none missed. Of the 11 ms, WebKit's key handling takes about 8 and waiting for the next screen
frame about 5 (each a stage's own worst case); the daemon's echo is 2.

**Shortcuts (automated):** Cmd+C, K, =, -, 0 send nothing to the program; Cmd+V sends only the paste; Ctrl+C, Z, D
reach it.

**Hand check (by a person, about 15 minutes):** accented letters with Option, Japanese input (inline, commits once, Escape
as Terminal.app), dictation, copy to another app and fast typing all work, and the feel matched Terminal.app.

**Found and fixed:** holding a letter did not repeat it (macOS's accent popup), so `hjkl` did not repeat in vim; the
app now turns the popup off for itself, and held keys repeat. Also fixed: the window answered colour queries itself,
and wide-window mouse clicks past column 95 reached the program as wrong keys.

**Known gap:** a dead key followed by a letter it cannot combine with (Option+e, then x) sends the accent twice and
loses the x (Terminal.app sends it once and also loses the x). The double comes from xterm.js 6.0.0's composition
handling; it goes to Step 3 with an upstream report.

## 3. Two clients and a guest on one terminal: pass

**Bet:** several clients share a terminal safely.

**What the tests prove** (SDK end to end, Rust, and QA's own suites):
- Two owners and a write guest type into one `cat` and all see the same bytes in the same order.
- A client that disconnects and reconnects gets a snapshot equal to what the others see.
- The size has one owner, taken only by typing or by the person resizing the window; checked from inside the terminal
  with `stty size`.
- A read-only guest's input is refused and never reaches the program. QA's grant matrix (5 principals x 5 methods x
  own, foreign and unknown terminals) found a foreign terminal answered exactly like an unknown one.
- A viewer that stops reading gets a fresh snapshot when its queue passes 8 MiB, and the others don't slow down (a
  3 million line flood took 6.16 s alone, 5.99 s beside a stalled viewer). A client that never drains is closed with
  a stated reason.

**Found and fixed in review and QA:** the exit notice reached only some viewers when a terminal closed; a closed terminal
could leave a background job running; on Linux, close could skip the kill; the client was never told why it was closed;
a one-column terminal crashed on a wide character.

**Step 3 item:** there is no WebSocket ping or idle timeout yet, so a client that vanishes without closing keeps the size
until the operating system notices the connection is gone.

## 4. Bench: pass

**Bet:** the daemon stays small and fast, with budgets that fail CI.

| Measure (release build) | Result | Budget |
|---|---|---|
| Idle memory, one shell and one viewer | 4.2-4.3 MB | under 50 MB (CI gate) |
| Keystroke echo p99, 1,000 keys | 0.15-0.2 ms | under 10 ms on a Mac; CI gate under 50 ms |
| Ping p99 while another terminal floods | 0.10-0.13 ms | under 50 ms, reported in CI |

CI runs the bench on every push, and two CI steps prove that each gate does fail (a 1 MB memory budget, a 0 ms echo
budget). The CI echo gate is 50 ms, not 10, because shared runners are noisy (decided at the start of this step); the
10 ms budget is checked on a person's machine with `--echo-p99-ms 10`.

## Left for later (filed in `docs/backlog/`)

Review nits, the test driver's small issues, and the items above: snapshot size and attach rate, ping and idle timeout,
tab stops, OSC 8, newer emoji widths, the doubled dead-key accent, and getting macOS CI to run.
