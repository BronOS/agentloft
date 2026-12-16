//! What a guest's stream may carry of the program's OSC strings: the palette only (OSC 4, 10, 11, 12, 104), so a
//! guest's colours follow the program. Every other OSC goes: titles and working folders (the v1 invariant: a guest
//! never sees a program's title or folder), and what programs put in the others: the clipboard (OSC 52, a yank that
//! need never be on screen), link targets and paths (OSC 8, 6, 9;9, 633, 1337). The client shows none of them, but
//! a browser's dev tools or a raw socket would.
//!
//! The filter reads the stream as xterm.js does. Its UTF-8 decoder drops bytes that are no UTF-8 (a lone
//! continuation, 0xF8 and up, an overlong form, a surrogate) and a lead cut by a byte that does not continue it. Its
//! parser runs the C0 controls it meets between ESC and `]` and ignores those inside an OSC string. An OSC string
//! starts at ESC ] or at U+009D, and ends at BEL, at ESC (ESC \\ is ST; any other ESC starts a sequence of its
//! own), at CAN or SUB, or at any C1 control (U+009C is ST, U+009D starts another string). Its number is the digits
//! before the first `;`; anything else there makes xterm.js ignore the string, so it is dropped too. What may start
//! a string, and a string whose number is not read yet, is held until the next feed shows what it is.

/// Keeps a stream's OSC strings to the palette ones, a feed at a time.
#[derive(Default)]
pub struct OscFilter {
    utf8: Utf8,
    state: State,
    /// ESC held while what follows is unknown, or an OSC's introducer and digits while its number is.
    held: Vec<u8>,
    /// The OSC's number so far (saturating) and how many digits it had.
    number: u32,
    digits: usize,
    /// The ESC held ended a dropped string: an ST after it (ESC \\) goes with the string.
    after_drop: bool,
}

#[derive(Default, Clone, Copy, PartialEq, Eq, Debug)]
enum State {
    /// Outside an OSC string, or inside a palette one (whose end is found the same way).
    #[default]
    Ground,
    /// ESC held.
    Escape,
    /// An OSC's introducer held, and its digits so far.
    Number,
    /// Inside an OSC string being dropped.
    Drop,
}

/// The palette's OSCs, which reach guests.
const PALETTE: [u32; 5] = [4, 10, 11, 12, 104];

/// Digits past this many: dropped (no OSC number is that long), so nothing held grows without end.
const MAX_DIGITS: usize = 16;

/// A unit of the stream as xterm.js's decoder yields it: a character, or bytes it drops.
enum Unit<'a> {
    Char(u32, &'a [u8]),
    Invalid(&'a [u8]),
}

/// A UTF-8 decoder that drops what is not UTF-8, as xterm.js's does.
#[derive(Default)]
struct Utf8 {
    buf: [u8; 4],
    len: usize,
    need: usize,
}

impl Utf8 {
    /// Hands `b`'s units to `f`: none while a character is incomplete.
    fn push(&mut self, b: u8, f: &mut impl FnMut(Unit)) {
        if self.need > 0 {
            if b & 0xc0 == 0x80 {
                self.buf[self.len] = b;
                self.len += 1;
                if self.len == self.need {
                    let bytes = &self.buf[..self.len];
                    let mut cp = u32::from(bytes[0] & (0x7f >> self.len));
                    for &c in &bytes[1..] {
                        cp = cp << 6 | u32::from(c & 0x3f);
                    }
                    let valid = match self.len {
                        2 => cp >= 0x80,
                        3 => cp >= 0x800 && !(0xd800..=0xdfff).contains(&cp),
                        _ => (0x1_0000..=0x10_ffff).contains(&cp),
                    };
                    f(if valid { Unit::Char(cp, bytes) } else { Unit::Invalid(bytes) });
                    self.need = 0;
                }
                return;
            }
            // Cut by a byte that does not continue it: dropped, and that byte read afresh.
            f(Unit::Invalid(&self.buf[..self.len]));
            self.need = 0;
        }
        let need = match b {
            0x00..=0x7f => return f(Unit::Char(u32::from(b), &[b])),
            0xc0..=0xdf => 2,
            0xe0..=0xef => 3,
            0xf0..=0xf7 => 4,
            _ => return f(Unit::Invalid(&[b])),
        };
        self.buf[0] = b;
        (self.len, self.need) = (1, need);
    }
}

impl OscFilter {
    /// `bytes` without the OSC strings a guest may not see; what may start one is held back for the next feed.
    pub fn filter(&mut self, bytes: &[u8]) -> Vec<u8> {
        let mut out = Vec::with_capacity(bytes.len());
        let mut utf8 = std::mem::take(&mut self.utf8);
        for &b in bytes {
            utf8.push(b, &mut |unit| self.unit(unit, &mut out));
        }
        self.utf8 = utf8;
        out
    }

    fn unit(&mut self, unit: Unit, out: &mut Vec<u8>) {
        match self.state {
            State::Ground => self.ground(unit, out),
            State::Escape => self.escape(unit, out),
            State::Number => self.number(unit, out),
            State::Drop => self.drop(unit, out),
        }
    }

    fn ground(&mut self, unit: Unit, out: &mut Vec<u8>) {
        match unit {
            Unit::Char(0x1b, bytes) => {
                self.held.extend_from_slice(bytes);
                self.state = State::Escape;
            }
            Unit::Char(0x9d, bytes) => self.start(bytes),
            Unit::Char(_, bytes) | Unit::Invalid(bytes) => out.extend_from_slice(bytes),
        }
    }

    fn escape(&mut self, unit: Unit, out: &mut Vec<u8>) {
        let after_drop = std::mem::take(&mut self.after_drop);
        match unit {
            // xterm.js drops these bytes, and runs these controls without leaving the escape: out now, ESC still held.
            Unit::Invalid(bytes) | Unit::Char(0x00..=0x17 | 0x19 | 0x1c..=0x1f | 0x7f, bytes) => {
                self.after_drop = after_drop;
                out.extend_from_slice(bytes);
            }
            Unit::Char(0x5d, bytes) => {
                self.held.extend_from_slice(bytes);
                self.start(&[]);
            }
            Unit::Char(0x5c, _) if after_drop => {
                self.held.clear();
                self.state = State::Ground;
            }
            unit => {
                out.append(&mut self.held);
                self.state = State::Ground;
                self.ground(unit, out);
            }
        }
    }

    /// An OSC string starts: `introducer` is held (after an ESC held already, if that started it).
    fn start(&mut self, introducer: &[u8]) {
        self.held.extend_from_slice(introducer);
        (self.number, self.digits) = (0, 0);
        self.state = State::Number;
    }

    fn number(&mut self, unit: Unit, out: &mut Vec<u8>) {
        let palette = self.digits > 0 && PALETTE.contains(&self.number);
        match unit {
            Unit::Char(c @ 0x30..=0x39, bytes) => {
                if self.digits == MAX_DIGITS {
                    self.held.clear();
                    self.state = State::Drop;
                    return;
                }
                self.held.extend_from_slice(bytes);
                self.number = self.number.saturating_mul(10).saturating_add(c - 0x30);
                self.digits += 1;
            }
            // Bytes xterm.js drops and controls it ignores here: nothing to the string, so not held.
            Unit::Invalid(_) | Unit::Char(0x00..=0x06 | 0x08..=0x17 | 0x19 | 0x1c..=0x1f, _) => {}
            Unit::Char(0x3b, bytes) if palette => {
                out.append(&mut self.held);
                out.extend_from_slice(bytes);
                self.state = State::Ground;
            }
            // Ended with a number alone (OSC 104 resets the palette), or by what ends any string.
            Unit::Char(0x07 | 0x18 | 0x1a | 0x1b | 0x80..=0x9f, _) => {
                if palette {
                    out.append(&mut self.held);
                    self.state = State::Ground;
                    self.ground(unit, out);
                } else {
                    self.held.clear();
                    self.state = State::Drop;
                    self.drop(unit, out);
                }
            }
            // Another OSC, or one xterm.js ignores (a `;` without digits, anything but a digit).
            Unit::Char(..) => {
                self.held.clear();
                self.state = State::Drop;
            }
        }
    }

    fn drop(&mut self, unit: Unit, out: &mut Vec<u8>) {
        match unit {
            Unit::Char(0x07 | 0x9c, _) => self.state = State::Ground,
            Unit::Char(0x1b, bytes) => {
                self.held.extend_from_slice(bytes);
                self.after_drop = true;
                self.state = State::Escape;
            }
            Unit::Char(0x9d, bytes) => self.start(bytes),
            Unit::Char(0x18 | 0x1a | 0x80..=0x9f, _) => {
                self.state = State::Ground;
                self.ground(unit, out);
            }
            Unit::Char(..) | Unit::Invalid(_) => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::OscFilter;

    /// `input` through a fresh filter, cut into two feeds at `cut`.
    fn split(input: &[u8], cut: usize) -> Vec<u8> {
        let mut f = OscFilter::default();
        let mut out = f.filter(&input[..cut]);
        out.extend(f.filter(&input[cut..]));
        out
    }

    /// Each case's output, however it is cut into two reads: every cut, so a sequence split anywhere is caught.
    fn check(input: &[u8], expected: &[u8]) {
        for cut in 0..=input.len() {
            assert_eq!(
                String::from_utf8_lossy(&split(input, cut)),
                String::from_utf8_lossy(expected),
                "{:?} cut at {cut}",
                String::from_utf8_lossy(input)
            );
        }
    }

    #[test]
    fn titles_and_the_working_folder_are_dropped() {
        check(b"a\x1b]0;/Users/owner/leak\x07b", b"ab");
        check(b"a\x1b]2;title \xc3\xa9\x1b\\b", b"ab"); // ended by ST, a two-byte character inside
        check(b"\x1b]1;icon\x07\x1b]7;file://host/Users/owner\x1b\\x", b"x");
        check(b"\x1b]00;leading zeros\x07x", b"x");
        check(b"\x1b]00000000000000000000000002;many zeros\x07x", b"x");
        check(b"\x1b]2\x07x", b"x"); // no text at all
        check(b"\xc2\x9d0;C1 introducer\xc2\x9cx", b"x"); // U+009D ... U+009C, as xterm.js reads them
    }

    /// The security review's p32: what programs put in other OSCs (paths, hosts, the clipboard) never reaches a guest.
    #[test]
    fn every_other_osc_is_dropped_too() {
        for osc in [
            &b"\x1b]8;;file://MBP/Users/owner/secret.txt\x1b\\secret.txt\x1b]8;;\x1b\\"[..],
            b"\x1b]1337;CurrentDir=/Users/owner\x07\x1b]1337;RemoteHost=owner@host\x07",
            b"\x1b]633;P;Cwd=/Users/owner\x07",
            b"\x1b]9;9;/Users/owner\x1b\\\x1b]6;file://host/Users/owner/doc.txt\x07",
            b"\x1b]52;c;cGFzc3dvcmQ=\x07",
            b"\x1b]70;x\x07\x1b];z\x07\x1b]a;w\x07\x1b]12345678901234567890;x\x07",
        ] {
            let mut input = osc.to_vec();
            input.extend_from_slice(b"kept");
            let expected: &[u8] = if osc.starts_with(b"\x1b]8") { b"secret.txtkept" } else { b"kept" };
            check(&input, expected);
        }
    }

    /// The palette follows the program: OSC 4, 10, 11, 12 and 104 pass, as they came.
    #[test]
    fn palette_changes_pass() {
        for keep in [
            &b"\x1b]4;1;rgb:ff/00/00\x1b\\"[..],
            b"\x1b]10;?\x07\x1b]11;rgb:0000/0000/0000\x07\x1b]12;#ffffff\x07",
            b"\x1b]104\x07\x1b]104;1;2\x07\x1b]04;3;red\x07",
            b"\xc2\x9d4;2;blue\xc2\x9c",
        ] {
            check(keep, keep);
        }
    }

    /// The security review's p33: bytes xterm.js skips (C0 controls it ignores or executes, bytes that are no UTF-8)
    /// do not hide an OSC from the filter.
    #[test]
    fn bytes_xterm_skips_hide_nothing() {
        check(b"\x1b]\x000;t\x07x", b"x");
        check(b"\x1b]\x010;t\x07x", b"x");
        check(b"\x1b]\x800;t\x07x", b"x");
        check(b"\x1b]\xff0;t\x07x", b"x");
        check(b"\x1b]\xc0\x800;t\x07x", b"x"); // an overlong NUL
        check(b"\x1b]\xed\xa0\x800;t\x07x", b"x"); // a surrogate
        check(b"\x1b]\x00\x007;file://host/Users/owner\x07x", b"x");
        check(b"\xc2\x9d\x000;t\x07x", b"x");
        // Between ESC and ]: xterm.js drops the bad byte and runs the control, then starts the string.
        check(b"\x1b\x80]0;t\x07x", b"\x80x");
        check(b"\x1b\x00]0;t\x07x", b"\x00x");
        // Inside a dropped string, a control it ignores ends nothing.
        check(b"\x1b]0;a\x00b\x0ac\x07x", b"x");
    }

    #[test]
    fn what_ends_a_string_is_kept_as_it_would_act() {
        // ESC ends the string and starts a sequence of its own.
        check(b"\x1b]0;t\x1b[1mx", b"\x1b[1mx");
        // CAN aborts it, and is still a control.
        check(b"\x1b]0;t\x18x", b"\x18x");
        // A C1 control ends it too; a C1 introducer starts the next string.
        check(b"\x1b]0;t\xc2\x85x", b"\xc2\x85x");
        check(b"\x1b]0;t\xc2\x9d2;u\x07x", b"x");
        // A character cut by a bad byte is dropped as xterm.js drops it; what follows still counts.
        check(b"\x1b]0;t\xc2\x07x", b"x");
        // Back to back.
        check(b"\x1b]0;a\x07\x1b]2;b\x07x", b"x");
    }

    #[test]
    fn other_sequences_pass_untouched() {
        for keep in [
            &b"\x1b[31mred\x1b[0m\x1bM\x1b7\x1b8 \xc2\xa0\xc3\xa9 \xc2\x85 \xf0\x9f\x98\x80"[..],
            b"\x1bP1$r0m\x1b\\\x1b(B\x1b(]x",
            b"bad \x80 \xff \xc0\x80 bytes pass to whoever drops them",
        ] {
            check(keep, keep);
        }
    }

    #[test]
    fn a_cut_sequence_is_held_until_it_is_known() {
        let mut f = OscFilter::default();
        assert_eq!(f.filter(b"x\x1b]"), b"x");
        assert_eq!(f.filter(b"11;rgb:0/0/0\x07"), b"\x1b]11;rgb:0/0/0\x07");
        assert_eq!(f.filter(b"\x1b]0;/Users/own"), b"");
        assert_eq!(f.filter(b"er/leak\x07y"), b"y");
    }

    /// What is held while an OSC's number is unknown stays bounded, whatever the program sends.
    #[test]
    fn nothing_held_grows_without_end() {
        let mut f = OscFilter::default();
        assert_eq!(f.filter(b"\x1b]"), b"");
        for _ in 0..10_000 {
            f.filter(b"\x000");
        }
        assert!(f.held.len() <= 64, "{} bytes held", f.held.len());
        assert_eq!(f.filter(b"4;1;red\x07x"), b"x", "an OSC too long to read is dropped");
    }
}
