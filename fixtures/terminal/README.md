# Terminal fixtures

Recorded program output, replayed by the fidelity harness (`sdk/test/fidelity`).

- **Format** (`daemon/src/terminal/fixture.rs`): a JSON header line (cols, rows, argv, note), then records. Each record is a kind byte (`o` output, `r` resize), a u32 big-endian length, then the payload.
- **Recording:** `target/debug/fidelity-record` runs the program on a real pty and types `keys/<name>.keys` into it. It answers the program's queries as the daemon does.
- **Gating:** fixtures named `resize-*` and `known-*` are reported, not gated.
- **Never run by tests:** no test runs a real program to make these files. The Claude Code fixture was recorded once, by hand.

One entry per fixture: what it exercises, then how it was made, its size and its terminal size.

- `colours.rec`: 16 colours under each attribute, the 256-colour table, a truecolour ramp, underline styles and colours, a background erase, and a pen left set at the end.
  `sh scripts/colours.sh`; 16,292 bytes; 80x24.
- `wide.rec`: CJK, fullwidth and emoji up to Unicode 11; emoji with VS16 and in text style; flags and ZWJ sequences; combining accents; box drawing; wide characters at the wrap edge; tabs.
  `cat scripts/wide.txt`; 1,312 bytes; 80x24.
- `modes.rec` (hand-written): keypad and cursor keys, mouse tracking and SGR encoding, focus, bracketed paste, a scroll region, origin, insert, DEC line drawing in G0 and in G1 with SO/SI, DECSC/DECRC, a hidden beam cursor, synchronized output, autowrap off, a pending wrap, and a pen left set.
  `sh scripts/modes.sh`; 1,444 bytes; 80x24.
- `edges.rec` (hand-written): where a grid and xterm.js part ways. A scroll region set on the alternate screen and the
  normal screen scrolled after it (each screen has its own); `?47` and `?1047`; bytes that are not UTF-8 (shown as
  nothing); DECRC after the screen scrolled; REP; custom tab stops, left set.
  `sh scripts/edges.sh`; 1,615 bytes; 80x24.
- `alt.rec` (hand-written): the alternate screen entered after real content (colours, scrollback, a wrapped line, a
  scroll region, the cursor), so the normal screen behind it is compared while the alternate one shows; reverse
  wraparound and SGR-pixel mouse reports left set.
  `sh scripts/alt.sh`; 1,266 bytes; 80x24.
- `scrollback.rec`: 1,300 lines, past the 1,000-line scrollback, with wrapped and coloured lines among them.
  `sh scripts/scrollback.sh`; 50,335 bytes; 80x24.
- `vim.rec`: the alternate screen with the normal one behind it, cursor addressing, insertion of wide text, visual mode, search, line numbers.
  `/usr/bin/vim --clean` on `scripts/wide.txt`, `keys/vim.keys`; 6,264 bytes; 80x24.
- `htop.rec`: a full-screen redraw with colours, a sort change, and the help screen.
  `htop -u nobody`, `keys/htop.keys`; 8,301 bytes; 80x24.
- `less.rec`: paging, search highlight, scrolling back, and the help screen, on the alternate screen.
  `less docs/design/foundations.md`, `keys/less.keys`; 10,407 bytes; 80x24.
- `claude-code.rec`: Claude Code's own UI, inline on the normal screen (no alternate screen or mouse tracking in 2.1.347):
  truecolour, bracketed paste, focus reports, ?2031, and its queries (DA1, XTVERSION, kitty keyboard); one prompt, then /exit.
  `claude --setting-sources project --permission-mode default --model claude-haiku-5-5` in this repository, so no
  user settings (status line, hooks, plugins) are on screen; `keys/claude-code.keys`; 7,326 bytes; 100x30. Scrubbed
  with `sdk/test/fidelity/scrub.ts` (plan name and session id, same length).
- `resize-vim.rec` (not gating): vim resized to 100x30, then to 60x20. No grid reflows as xterm.js does.
  `keys/resize-vim.keys`; 7,926 bytes; 80x24 at the start.
- `known-gaps.rec` (not gating): what the grids lose. Blink and overline, and emoji newer than Unicode 11 (one cell in xterm.js with unicode11, two in the grids).
  `cat scripts/known-gaps.txt`; 305 bytes; 80x24.
