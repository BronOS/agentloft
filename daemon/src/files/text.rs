//! Whether a file is text, and what of: told from its bytes as they are read, a chunk at a time, never held whole.
//! v1's rules: a NUL near the start makes it no text (git's own test), and lines end in CRLF only when all of them do.

use agentloft_protocol::{FileText, LineEnds};

/// A NUL in the first this many bytes makes a file no text.
pub const SNIFFED: usize = 8000;
const BOM: &[u8] = &[0xef, 0xbb, 0xbf];

/// A file's bytes read so far.
pub struct Scan {
    seen: usize,
    first: Vec<u8>,
    nul: bool,
    lf: usize,
    crlf: usize,
    after_cr: bool,
    utf8: bool,
    /// The start of a character whose other bytes have not come yet.
    open: Vec<u8>,
}

impl Scan {
    pub fn new() -> Scan {
        Scan { seen: 0, first: Vec::new(), nul: false, lf: 0, crlf: 0, after_cr: false, utf8: true, open: Vec::new() }
    }

    pub fn feed(&mut self, chunk: &[u8]) {
        self.nul |= chunk[..chunk.len().min(SNIFFED.saturating_sub(self.seen))].contains(&0);
        self.first.extend(chunk.iter().take(BOM.len() - self.first.len()));
        self.seen = self.seen.saturating_add(chunk.len());
        for &b in chunk {
            if b == b'\n' {
                self.lf += 1;
                self.crlf += usize::from(self.after_cr);
            }
            self.after_cr = b == b'\r';
        }
        if self.utf8 {
            let mut bytes = std::mem::take(&mut self.open);
            bytes.extend_from_slice(chunk);
            if let Err(e) = std::str::from_utf8(&bytes) {
                self.utf8 = e.error_len().is_none();
                self.open = bytes.split_off(e.valid_up_to());
            }
        }
    }

    /// It is no text, whatever comes after.
    pub fn is_binary(&self) -> bool {
        self.nul
    }

    /// What the bytes are, `None` when no text, and how many at the end are not to be shown: with `cut` the file goes
    /// on, and a character cut in two is left out rather than called broken.
    pub fn end(self, cut: bool) -> (Option<FileText>, usize) {
        if self.nul {
            return (None, 0);
        }
        let utf8 = self.utf8 && (cut || self.open.is_empty());
        let line_ends = match self.crlf {
            0 => LineEnds::Lf,
            n if n == self.lf => LineEnds::Crlf,
            _ => LineEnds::Mixed,
        };
        let left_out = if utf8 { self.open.len() } else { 0 };
        (Some(FileText { utf8, line_ends, bom: self.first == BOM }), left_out)
    }
}

#[cfg(test)]
mod tests {
    use proptest::prelude::*;

    use super::*;

    fn scan(bytes: &[u8], step: usize, cut: bool) -> (Option<FileText>, usize) {
        let mut scan = Scan::new();
        bytes.chunks(step.max(1)).for_each(|c| scan.feed(c));
        scan.end(cut)
    }

    fn text(bytes: &[u8]) -> FileText {
        scan(bytes, 4096, false).0.expect("text")
    }

    #[test]
    fn line_ends_are_crlf_only_when_all_are() {
        for (bytes, ends) in [
            ("", LineEnds::Lf),
            ("a", LineEnds::Lf),
            ("a\nb\n", LineEnds::Lf),
            ("a\r\nb\r\n", LineEnds::Crlf),
            ("a\r\nb", LineEnds::Crlf),
            ("a\r\nb\n", LineEnds::Mixed),
            ("a\rb", LineEnds::Lf),
        ] {
            assert_eq!(text(bytes.as_bytes()).line_ends, ends, "{bytes:?}");
        }
    }

    #[test]
    fn a_byte_order_mark_is_told_and_is_still_utf8() {
        assert_eq!(text(b"\xef\xbb\xbfa"), FileText { utf8: true, line_ends: LineEnds::Lf, bom: true });
        assert!(!text(b"\xef\xbb").bom);
        assert!(!text(b"a\xef\xbb\xbf").bom);
    }

    #[test]
    fn a_nul_near_the_start_is_no_text_and_another_encoding_still_is() {
        assert_eq!(scan(b"GIF\0", 2, false).0, None);
        assert_eq!(scan(&"a".encode_utf16().flat_map(u16::to_le_bytes).collect::<Vec<_>>(), 9, false).0, None);
        let mut late = vec![b'a'; SNIFFED];
        late.push(0);
        assert!(scan(&late, 1000, false).0.is_some(), "past the start it is a character like another");
        assert!(!text(b"caf\xe9 au lait").utf8, "Latin-1");
        assert!(!text("café".as_bytes().split_last().unwrap().1).utf8, "a character without its end");
    }

    #[test]
    fn a_cut_leaves_the_split_character_out() {
        let bytes = "ab€".as_bytes();
        assert_eq!(scan(&bytes[..4], 4, true), (Some(FileText { utf8: true, line_ends: LineEnds::Lf, bom: false }), 2));
        assert_eq!(scan(bytes, 1, true).1, 0);
    }

    proptest! {
        /// However the bytes come in, the answer is the one for all of them at once.
        #[test]
        fn chunks_change_nothing(
            parts in prop::collection::vec(prop::sample::select(vec![
                &b"a"[..], b"\n", b"\r\n", b"\r", "é".as_bytes(), "€".as_bytes(), "😀".as_bytes(), b"\xff",
                b"\xe2\x82", b"\xef\xbb\xbf",
            ]), 0..30),
            step in 1usize..9,
        ) {
            let bytes = parts.concat();
            let (got, _) = scan(&bytes, step, false);
            let got = got.unwrap();
            prop_assert_eq!(got.utf8, std::str::from_utf8(&bytes).is_ok());
            prop_assert_eq!(got.bom, bytes.starts_with(BOM));
            let lf = bytes.iter().filter(|b| **b == b'\n').count();
            let crlf = bytes.windows(2).filter(|w| w == b"\r\n").count();
            let ends = if crlf == 0 { LineEnds::Lf } else if crlf == lf { LineEnds::Crlf } else { LineEnds::Mixed };
            prop_assert_eq!(got.line_ends, ends);
            // What a cut shows of UTF-8 text is whole characters.
            if let (Some(FileText { utf8: true, .. }), out) = scan(&bytes, step, true) {
                prop_assert!(std::str::from_utf8(&bytes[..bytes.len() - out]).is_ok());
            }
        }
    }
}
