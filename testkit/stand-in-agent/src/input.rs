//! The keys and pastes the terminal sends, read byte by byte with the state kept across reads: a paste arrives in
//! many chunks, and its end marker can be split anywhere.

/// One thing the person (or a sender) did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Key {
    /// Typed text (one character).
    Text(String),
    /// A bracketed paste: the bytes between `ESC[200~` and `ESC[201~`, as they came.
    Paste(Vec<u8>),
    Enter,
    Backspace,
    CtrlC,
    CtrlD,
    /// A lone Escape (not the start of a sequence).
    Esc,
}

const PASTE_START: &[u8] = b"\x1b[200~";
const PASTE_END: &[u8] = b"\x1b[201~";

#[derive(Debug, Default)]
enum State {
    #[default]
    Normal,
    /// After ESC: the bytes of the sequence so far, ESC included.
    Escape(Vec<u8>),
    Paste(Vec<u8>),
    /// Part of a UTF-8 character.
    Utf8(Vec<u8>, usize),
}

#[derive(Debug, Default)]
pub struct Parser {
    state: State,
    /// Within one read: a paste ended, then text came after it. As in Claude Code's input, a CR after that, in the
    /// same read, is part of the typed text (a newline), not Enter: only a CR that comes alone, or right after the
    /// paste's end, submits.
    typed_after_paste: Option<bool>,
}

impl Parser {
    pub fn feed(&mut self, bytes: &[u8]) -> Vec<Key> {
        let mut out = Vec::new();
        self.typed_after_paste = None;
        for &b in bytes {
            self.byte(b, &mut out);
        }
        out
    }

    /// Whether a lone ESC is waiting: the caller calls [`Parser::flush`] if nothing more comes soon.
    pub fn pending_escape(&self) -> bool {
        matches!(&self.state, State::Escape(seq) if seq.len() == 1)
    }

    /// Nothing followed a lone ESC: it was the Escape key.
    pub fn flush(&mut self) -> Vec<Key> {
        if self.pending_escape() {
            self.state = State::Normal;
            return vec![Key::Esc];
        }
        Vec::new()
    }

    fn byte(&mut self, b: u8, out: &mut Vec<Key>) {
        match std::mem::take(&mut self.state) {
            State::Normal => self.normal(b, out),
            State::Escape(mut seq) => {
                seq.push(b);
                if seq.len() == 2 && b != b'[' && b != b'O' {
                    // ESC then another key: Escape, then that key.
                    out.push(Key::Esc);
                    self.normal(b, out);
                } else if seq.len() > 2 && (0x40..=0x7e).contains(&b) {
                    // The end of a CSI or SS3 sequence.
                    if seq == PASTE_START {
                        self.state = State::Paste(Vec::new());
                    }
                    // Any other sequence (arrows, focus) is dropped.
                } else if seq.len() > 32 {
                    // Not a sequence we know: dropped.
                } else {
                    self.state = State::Escape(seq);
                }
            }
            State::Paste(mut text) => {
                text.push(b);
                if text.ends_with(PASTE_END) {
                    text.truncate(text.len() - PASTE_END.len());
                    out.push(Key::Paste(text));
                    self.typed_after_paste = Some(false);
                } else {
                    self.state = State::Paste(text);
                }
            }
            State::Utf8(mut bytes, need) => {
                bytes.push(b);
                if bytes.len() == need {
                    out.push(Key::Text(String::from_utf8_lossy(&bytes).into_owned()));
                    self.typed_after_paste = self.typed_after_paste.map(|_| true);
                } else {
                    self.state = State::Utf8(bytes, need);
                }
            }
        }
    }

    fn normal(&mut self, b: u8, out: &mut Vec<Key>) {
        match b {
            0x1b => self.state = State::Escape(vec![b]),
            b'\r' | b'\n' if self.typed_after_paste == Some(true) => out.push(Key::Text("\n".into())),
            b'\r' | b'\n' => out.push(Key::Enter),
            0x7f | 0x08 => out.push(Key::Backspace),
            0x03 => out.push(Key::CtrlC),
            0x04 => out.push(Key::CtrlD),
            0x00..=0x1f => {}
            0x20..=0x7e => {
                out.push(Key::Text((b as char).to_string()));
                self.typed_after_paste = self.typed_after_paste.map(|_| true);
            }
            _ => {
                let need = match b {
                    0xc0..=0xdf => 2,
                    0xe0..=0xef => 3,
                    0xf0..=0xf7 => 4,
                    _ => return,
                };
                self.state = State::Utf8(vec![b], need);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_paste_split_anywhere_is_one_paste() {
        let whole = b"\x1b[200~hello\rworld\x1b[201~\r".to_vec();
        for cut in 0..whole.len() {
            let mut p = Parser::default();
            let mut keys = p.feed(&whole[..cut]);
            keys.extend(p.feed(&whole[cut..]));
            assert_eq!(keys, [Key::Paste(b"hello\rworld".to_vec()), Key::Enter], "cut at {cut}");
        }
    }

    /// Text typed after a paste in the same read takes a CR after it as a newline; a CR in a read of its own, or right
    /// after the paste's end, or after typed text with no paste, is Enter.
    #[test]
    fn a_cr_after_text_typed_behind_a_paste_in_one_read_is_a_newline() {
        let text = |s: &str| s.chars().map(|c| Key::Text(c.to_string())).collect::<Vec<_>>();
        let mut p = Parser::default();
        let mut want = vec![Key::Paste(b"notes".to_vec())];
        want.extend(text("ok\n"));
        assert_eq!(p.feed(b"\x1b[200~notes\x1b[201~ok\r"), want);
        assert_eq!(p.feed(b"\r"), [Key::Enter], "alone");
        let mut want = vec![Key::Paste(b"notes".to_vec())];
        want.extend(text("ok"));
        assert_eq!(p.feed(b"\x1b[200~notes\x1b[201~ok"), want);
        assert_eq!(p.feed(b"\r"), [Key::Enter], "the next read");
        assert_eq!(p.feed(b"\x1b[200~x\x1b[201~\r"), [Key::Paste(b"x".to_vec()), Key::Enter]);
        let mut want = vec![Key::Paste(b"x".to_vec())];
        want.extend(text("é\n"));
        assert_eq!(p.feed("\x1b[200~x\x1b[201~é\r".as_bytes()), want, "a line of other characters too");
        let mut want = text("ls");
        want.push(Key::Enter);
        assert_eq!(p.feed(b"ls\r"), want, "no paste");
    }

    #[test]
    fn a_lone_escape_waits_for_a_flush() {
        let mut p = Parser::default();
        assert!(p.feed(b"\x1b").is_empty());
        assert!(p.pending_escape());
        assert_eq!(p.flush(), [Key::Esc]);
        assert_eq!(p.feed(b"\x1bx"), [Key::Esc, Key::Text("x".into())]);
    }

    #[test]
    fn sequences_are_dropped_and_text_kept() {
        let mut p = Parser::default();
        assert_eq!(p.feed("\x1b[Aé\x1b[I\x7f".as_bytes()), [Key::Text("é".into()), Key::Backspace]);
    }
}
