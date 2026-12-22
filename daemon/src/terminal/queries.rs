//! The daemon's answers to the program's terminal queries. Clients never answer (the sdk's `muteQueries` swallows
//! these same queries in every xterm.js), so the answers must be the ones xterm.js 6 gives: the program then picks the
//! features xterm.js really has. The kitty keyboard query and XTVERSION go unanswered, as in xterm.js: answering the
//! first would switch programs to a key encoding xterm.js never sends.

use super::snapshot::{Modes, MouseEncoding, MouseMode, Query};

/// The clients' default theme (xterm.js's defaults), for the colour queries.
pub const FOREGROUND: (u8, u8, u8) = (0xff, 0xff, 0xff);
pub const BACKGROUND: (u8, u8, u8) = (0x00, 0x00, 0x00);
pub const CURSOR: (u8, u8, u8) = (0xff, 0xff, 0xff);

/// The colours a terminal's colour queries (OSC 10, 11 and 12) answer: a tab's own, from the client that opened it or
/// the size owner's report, else the clients' default theme.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Colours {
    pub fg: (u8, u8, u8),
    pub bg: (u8, u8, u8),
    pub cursor: (u8, u8, u8),
}

impl Default for Colours {
    fn default() -> Self {
        Colours { fg: FOREGROUND, bg: BACKGROUND, cursor: CURSOR }
    }
}

impl Colours {
    /// From a client's report: each colour `#rrggbb`.
    pub fn parse(fg: &str, bg: &str, cursor: &str) -> Option<Colours> {
        Some(Colours { fg: rgb(fg)?, bg: rgb(bg)?, cursor: rgb(cursor)? })
    }
}

/// `#rrggbb` (either case).
fn rgb(s: &str) -> Option<(u8, u8, u8)> {
    let hex = s.strip_prefix('#').filter(|h| h.len() == 6 && h.bytes().all(|b| b.is_ascii_hexdigit()))?;
    let byte = |i: usize| u8::from_str_radix(&hex[i..i + 2], 16).ok();
    Some((byte(0)?, byte(2)?, byte(4)?))
}

/// What the answers read from the terminal at the moment of the query.
pub struct Answering<'a> {
    pub modes: &'a Modes,
    pub colours: Colours,
    /// The cursor, 0-based on the screen.
    pub row: u16,
    pub col: u16,
    /// The last column was just written; xterm.js then reports the column after it.
    pub pending_wrap: bool,
    pub alt_screen: bool,
    /// The active screen's scroll region (0-based, inclusive) and its height.
    pub region: Option<(u16, u16)>,
    pub rows: u16,
}

/// The bytes that answer `query`.
pub fn answer(query: &Query, at: &Answering) -> Vec<u8> {
    match query {
        Query::PrimaryAttributes => b"\x1b[?1;2c".to_vec(),
        Query::SecondaryAttributes => b"\x1b[>0;276;0c".to_vec(),
        Query::Status => b"\x1b[0n".to_vec(),
        Query::CursorPosition => format!("\x1b[{};{}R", at.row + 1, report_col(at)).into_bytes(),
        Query::ExtendedCursorPosition => format!("\x1b[?{};{}R", at.row + 1, report_col(at)).into_bytes(),
        Query::Setting(name) => {
            // xterm.js 6 reports fixed values for all but the scroll region and the cursor-blink option.
            let value = match name.as_str() {
                "m" => "0m".to_string(),
                // From the client's cursor options, which DECSCUSR does not change: a block, blinking after `?12h`.
                " q" => format!("{} q", 2 - u8::from(at.modes.cursor_blink == Some(true))),
                "\"q" => "0\"q".to_string(),
                "\"p" => "61;1\"p".to_string(),
                "r" => {
                    let (top, bottom) = at.region.unwrap_or((0, at.rows.saturating_sub(1)));
                    format!("{};{}r", top + 1, bottom + 1)
                }
                _ => return b"\x1bP0$r\x1b\\".to_vec(),
            };
            format!("\x1bP1$r{value}\x1b\\").into_bytes()
        }
        Query::Mode { private: true, mode } => format!("\x1b[?{mode};{}$y", private_mode(*mode, at)).into_bytes(),
        Query::Mode { private: false, mode } => {
            let state = match mode {
                4 => set(at.modes.insert),
                20 => set(at.modes.newline),
                // Keyboard action and send/receive: permanently reset and set in xterm.js.
                2 => 4,
                12 => 3,
                _ => 0,
            };
            format!("\x1b[{mode};{state}$y").into_bytes()
        }
        Query::Color { which, bel } => {
            let end = if *bel { "\x07" } else { "\x1b\\" };
            let mut out = String::new();
            for slot in which {
                let (r, g, b) = match slot {
                    10 => at.colours.fg,
                    11 => at.colours.bg,
                    _ => at.colours.cursor,
                };
                out.push_str(&format!("\x1b]{slot};rgb:{r:02x}{r:02x}/{g:02x}{g:02x}/{b:02x}{b:02x}{end}"));
            }
            out.into_bytes()
        }
    }
}

/// DECRQM's state for a private mode, as xterm.js 6 reports it: 1 set, 2 reset, 3 permanently set, 4 permanently
/// reset, 0 unknown.
fn private_mode(mode: u16, at: &Answering) -> u8 {
    let m = at.modes;
    match mode {
        1 => set(m.app_cursor),
        6 => set(m.origin),
        7 => set(m.autowrap),
        25 => set(m.show_cursor),
        47 | 1047 | 1049 => set(at.alt_screen),
        66 => set(m.app_keypad),
        9 => set(m.mouse == MouseMode::X10),
        1000 => set(m.mouse == MouseMode::Click),
        1002 => set(m.mouse == MouseMode::Drag),
        1003 => set(m.mouse == MouseMode::Motion),
        1004 => set(m.focus),
        1006 => set(m.mouse_encoding == MouseEncoding::Sgr),
        1016 => set(m.mouse_encoding == MouseEncoding::SgrPixels),
        45 => set(m.reverse_wraparound),
        // Autorepeat is permanently set, backarrow-sends-backspace permanently reset, and `?1048` always reads set.
        8 => 3,
        67 => 4,
        1048 => 1,
        2004 => set(m.bracketed_paste),
        2026 => set(m.sync),
        12 => set(m.cursor_blink == Some(true)),
        1005 | 1015 => 4,
        _ => 0,
    }
}

/// The cursor's column as xterm.js reports it: past the last column while a wrap is pending.
fn report_col(at: &Answering) -> u16 {
    if at.pending_wrap { at.col + 2 } else { at.col + 1 }
}

fn set(on: bool) -> u8 {
    if on { 1 } else { 2 }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(modes: &Modes) -> Answering<'_> {
        let colours = Colours::default();
        Answering { modes, colours, row: 4, col: 9, pending_wrap: false, alt_screen: false, region: None, rows: 24 }
    }

    fn text(query: Query, at: &Answering) -> String {
        String::from_utf8(answer(&query, at)).expect("answers are ASCII")
    }

    #[test]
    fn device_attributes_are_xterm_js_6s() {
        let modes = Modes::default();
        assert_eq!(text(Query::PrimaryAttributes, &at(&modes)), "\x1b[?1;2c");
        assert_eq!(text(Query::SecondaryAttributes, &at(&modes)), "\x1b[>0;276;0c");
    }

    #[test]
    fn status_and_cursor_position() {
        let modes = Modes::default();
        assert_eq!(text(Query::Status, &at(&modes)), "\x1b[0n");
        assert_eq!(text(Query::CursorPosition, &at(&modes)), "\x1b[5;10R");
        let pending = Answering { pending_wrap: true, ..at(&modes) };
        assert_eq!(text(Query::CursorPosition, &pending), "\x1b[5;11R", "xterm.js reports the column past the last");
    }

    #[test]
    fn settings_are_reported_as_xterm_js_6_does() {
        let modes = Modes::default();
        let a = at(&modes);
        assert_eq!(text(Query::Setting("m".into()), &a), "\x1bP1$r0m\x1b\\");
        assert_eq!(text(Query::Setting(" q".into()), &a), "\x1bP1$r2 q\x1b\\");
        assert_eq!(text(Query::Setting("r".into()), &a), "\x1bP1$r1;24r\x1b\\");
        let region = Answering { region: Some((1, 3)), ..at(&modes) };
        assert_eq!(text(Query::Setting("r".into()), &region), "\x1bP1$r2;4r\x1b\\");
        assert_eq!(text(Query::Setting("zz".into()), &a), "\x1bP0$r\x1b\\");
        assert_eq!(text(Query::ExtendedCursorPosition, &a), "\x1b[?5;10R");
    }

    #[test]
    fn mode_reports_follow_the_modes() {
        let mut modes = Modes { bracketed_paste: true, sync: true, insert: true, ..Modes::default() };
        modes.mouse = MouseMode::Drag;
        modes.mouse_encoding = MouseEncoding::Sgr;
        let a = at(&modes);
        let report = |mode| text(Query::Mode { private: true, mode }, &a);
        assert_eq!(report(2004), "\x1b[?2004;1$y");
        assert_eq!(report(2026), "\x1b[?2026;1$y");
        assert_eq!(report(1), "\x1b[?1;2$y");
        assert_eq!(report(7), "\x1b[?7;1$y");
        assert_eq!(report(25), "\x1b[?25;1$y");
        assert_eq!(report(1002), "\x1b[?1002;1$y");
        assert_eq!(report(1000), "\x1b[?1000;2$y");
        assert_eq!(report(1006), "\x1b[?1006;1$y");
        assert_eq!(report(1049), "\x1b[?1049;2$y");
        assert_eq!(report(1005), "\x1b[?1005;4$y");
        assert_eq!(report(2027), "\x1b[?2027;0$y");
        assert_eq!(text(Query::Mode { private: false, mode: 4 }, &a), "\x1b[4;1$y");
        assert_eq!(text(Query::Mode { private: false, mode: 3 }, &a), "\x1b[3;0$y");
    }

    #[test]
    fn colour_queries_answer_the_default_theme_with_the_querys_terminator() {
        let modes = Modes::default();
        assert_eq!(text(Query::Color { which: vec![11], bel: true }, &at(&modes)), "\x1b]11;rgb:0000/0000/0000\x07");
        assert_eq!(text(Query::Color { which: vec![10], bel: false }, &at(&modes)), "\x1b]10;rgb:ffff/ffff/ffff\x1b\\");
    }

    #[test]
    fn colour_queries_answer_the_terminals_colours() {
        let modes = Modes::default();
        let colours = Colours::parse("#A0b1C2", "#102030", "#fe0001").expect("valid");
        let at = Answering { colours, ..at(&modes) };
        let all = text(Query::Color { which: vec![10, 11, 12], bel: true }, &at);
        assert_eq!(all, "\x1b]10;rgb:a0a0/b1b1/c2c2\x07\x1b]11;rgb:1010/2020/3030\x07\x1b]12;rgb:fefe/0000/0101\x07");
    }

    #[test]
    fn only_hash_rrggbb_is_a_colour() {
        for bad in ["102030", "#10203", "#1020304", "#10203g", "", "#", "rgb:10/20/30"] {
            assert_eq!(Colours::parse(bad, "#000000", "#000000"), None, "{bad:?}");
        }
    }
}
