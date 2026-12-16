//! Program titles and working folders kept from guests: a guest's stream carries no OSC 0, 1, 2 or 7 (the v1
//! invariant: a guest never sees a program's title or folder; the client shows none, but a raw socket would).
//!
//! The filter reads the stream as xterm.js does: an OSC string starts at ESC ] or at U+009D (a C1 control, as the
//! UTF-8 decoder hands it on), and ends at BEL, at ESC (ESC \\ is ST, any other ESC starts a sequence of its own), at
//! CAN or SUB, or at any C1 control (U+0080 to U+009F: U+009C is ST, U+009D starts another string). Its number is
//! the digits before the first `;`. A sequence cut at the end of one feed is held until the next shows what it is.

/// Drops OSC 0, 1, 2 and 7 from a stream, a feed at a time.
#[derive(Default)]
pub struct TitleFilter {
    state: State,
    /// The start of a sequence not known yet to be a title: ESC, 0xC2, or an OSC's introducer and digits.
    held: Vec<u8>,
    /// The digits read so far of the OSC being held (capped: past 7 it is no title anyway).
    number: u32,
}

#[derive(Default, Clone, Copy, PartialEq, Eq, Debug)]
enum State {
    #[default]
    Ground,
    /// ESC held.
    Escape,
    /// 0xC2 held: U+0080 to U+00BF follows; U+009D would start a string.
    C2,
    /// An OSC's introducer held, and its digits so far.
    Number,
    /// Inside a title being dropped.
    Drop,
    /// ESC inside a title being dropped.
    DropEscape,
    /// 0xC2 inside a title being dropped.
    DropC2,
}

/// Digits past this many: decided by the number so far (only zeros get there as a title), so nothing held grows
/// without end.
const MAX_DIGITS: usize = 16;

impl TitleFilter {
    /// `bytes` without the titles in them; what may start one is held back for the next feed.
    pub fn filter(&mut self, bytes: &[u8]) -> Vec<u8> {
        let mut out = Vec::with_capacity(bytes.len());
        for &b in bytes {
            self.byte(b, &mut out);
        }
        out
    }

    fn byte(&mut self, b: u8, out: &mut Vec<u8>) {
        match self.state {
            State::Ground => self.ground(b, out),
            State::Escape => {
                if b == b']' {
                    self.held.push(b);
                    self.start_number();
                } else {
                    self.release(out);
                    self.ground(b, out);
                }
            }
            State::C2 => {
                if b == 0x9d {
                    self.held.push(b);
                    self.start_number();
                } else {
                    self.release(out);
                    self.ground(b, out);
                }
            }
            State::Number => {
                if b.is_ascii_digit() && self.held.len() < MAX_DIGITS + 2 {
                    self.held.push(b);
                    self.number = (self.number * 10 + u32::from(b - b'0')).min(1000);
                } else if self.held.len() > 2 && matches!(self.number, 0 | 1 | 2 | 7) {
                    self.held.clear();
                    self.state = State::Drop;
                    self.byte(b, out);
                } else {
                    self.release(out);
                    self.ground(b, out);
                }
            }
            State::Drop => match b {
                0x07 => self.state = State::Ground,
                0x1b => self.state = State::DropEscape,
                0xc2 => self.state = State::DropC2,
                0x18 | 0x1a => {
                    out.push(b);
                    self.state = State::Ground;
                }
                _ => {}
            },
            State::DropEscape => {
                self.state = State::Ground;
                if b != b'\\' {
                    self.ground(0x1b, out);
                    self.byte(b, out);
                }
            }
            State::DropC2 => match b {
                0x9c => self.state = State::Ground,
                0x9d => {
                    self.held.extend_from_slice(&[0xc2, 0x9d]);
                    self.start_number();
                }
                0x80..=0x9f => {
                    out.extend_from_slice(&[0xc2, b]);
                    self.state = State::Ground;
                }
                _ => {
                    self.state = State::Drop;
                    self.byte(b, out);
                }
            },
        }
    }

    fn ground(&mut self, b: u8, out: &mut Vec<u8>) {
        match b {
            0x1b => {
                self.held.push(b);
                self.state = State::Escape;
            }
            0xc2 => {
                self.held.push(b);
                self.state = State::C2;
            }
            _ => out.push(b),
        }
    }

    fn start_number(&mut self) {
        self.number = 0;
        self.state = State::Number;
    }

    /// What was held is no title: out as it came.
    fn release(&mut self, out: &mut Vec<u8>) {
        out.append(&mut self.held);
        self.state = State::Ground;
    }
}

#[cfg(test)]
mod tests {
    use super::TitleFilter;

    /// `input` through a fresh filter, cut into two feeds at `cut`.
    fn split(input: &[u8], cut: usize) -> Vec<u8> {
        let mut f = TitleFilter::default();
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
        check(b"\x1b]2\x07x", b"x"); // no text at all
        check(b"\x1b]00000000000000000000000002;many zeros\x07x", b"x");
        check(b"\xc2\x9d0;C1 introducer\xc2\x9cx", b"x"); // U+009D ... U+009C, as xterm.js reads them
    }

    #[test]
    fn what_ends_a_title_is_kept_as_it_would_act() {
        // ESC ends the string and starts a sequence of its own.
        check(b"\x1b]0;t\x1b[1mx", b"\x1b[1mx");
        // CAN aborts it, and is still a control.
        check(b"\x1b]0;t\x18x", b"\x18x");
        // A C1 control ends it too; a C1 introducer starts the next string.
        check(b"\x1b]0;t\xc2\x85x", b"\xc2\x85x");
        check(b"\x1b]0;t\xc2\x9d2;u\x07x", b"x");
        // Back to back.
        check(b"\x1b]0;a\x07\x1b]2;b\x07x", b"x");
    }

    #[test]
    fn other_sequences_pass_untouched() {
        for keep in [
            &b"\x1b]8;;https://example.com\x1b\\link\x1b]8;;\x1b\\"[..],
            b"\x1b]10;?\x07\x1b]11;rgb:0000/0000/0000\x07",
            b"\x1b]70;x\x07\x1b]12;y\x07\x1b];z\x07\x1b]a;w\x07",
            b"\x1b]12345678901234567890;not a title\x07",
            b"\x1b[31mred\x1b[0m\x1bM\x1b7\x1b8 \xc2\xa0\xc3\xa9 \xc2\x85",
            b"\x1b]4;1;rgb:ff/00/00\x1b\\",
        ] {
            check(keep, keep);
        }
    }

    #[test]
    fn a_cut_sequence_is_held_until_it_is_known() {
        let mut f = TitleFilter::default();
        assert_eq!(f.filter(b"x\x1b]"), b"x");
        assert_eq!(f.filter(b"8;;u\x07"), b"\x1b]8;;u\x07");
        assert_eq!(f.filter(b"\x1b]0;/Users/own"), b"");
        assert_eq!(f.filter(b"er/leak\x07y"), b"y");
    }
}
