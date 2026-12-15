//! Binary frames: terminal bytes, daemon to client only (foundations §6, "binary frame `[terminal id, chunk number,
//! bytes]`"). A client that sends a binary frame is disconnected.
//!
//! Layout: a 9-byte header, then the payload.
//! - byte 0: kind, `0` output, `1` snapshot;
//! - bytes 1-4: terminal id, u32 big-endian;
//! - bytes 5-8: chunk number, u32 big-endian;
//! - bytes 9…: for output, the raw terminal bytes of that chunk; for a snapshot, `cols` u16 big-endian, `rows` u16
//!   big-endian, then the bytes that redraw the terminal's state after that chunk.
//!
//! A client draws a snapshot by resetting its terminal, resizing it to `cols` x `rows`, and writing the bytes; the
//! snapshot carries no full reset of its own. Output frames follow with chunk numbers counting up by one, wrapping
//! at `u32::MAX`; a gap means the client missed bytes and attaches again for a fresh snapshot.

use crate::methods::TerminalId;

/// The fixed header's length in bytes.
pub const HEADER_LEN: usize = 9;
/// A snapshot's size prefix (cols, rows) in bytes, after the header.
pub const SNAPSHOT_SIZE_LEN: usize = 4;

const KIND_OUTPUT: u8 = 0;
const KIND_SNAPSHOT: u8 = 1;

/// A decoded frame, borrowing its payload from the buffer it was decoded from.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Frame<'a> {
    /// The bytes the program wrote, as chunk `chunk`.
    Output { terminal: TerminalId, chunk: u32, bytes: &'a [u8] },
    /// The terminal's state after chunk `chunk`, at `cols` x `rows`.
    Snapshot { terminal: TerminalId, chunk: u32, cols: u16, rows: u16, bytes: &'a [u8] },
}

/// Why a buffer is not a frame.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DecodeError {
    /// Shorter than the header, or a snapshot shorter than the header and its size prefix.
    TooShort(usize),
    /// A kind byte this protocol does not know.
    UnknownKind(u8),
}

impl std::fmt::Display for DecodeError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            DecodeError::TooShort(n) => write!(f, "a frame of {n} bytes is shorter than its header"),
            DecodeError::UnknownKind(k) => write!(f, "unknown frame kind {k}"),
        }
    }
}

impl std::error::Error for DecodeError {}

/// Encodes a frame into one buffer, ready to send as a WebSocket binary message.
pub fn encode(frame: &Frame<'_>) -> Vec<u8> {
    let (kind, terminal, chunk, size, bytes) = match *frame {
        Frame::Output { terminal, chunk, bytes } => (KIND_OUTPUT, terminal, chunk, None, bytes),
        Frame::Snapshot { terminal, chunk, cols, rows, bytes } => {
            (KIND_SNAPSHOT, terminal, chunk, Some((cols, rows)), bytes)
        }
    };
    let mut out = Vec::with_capacity(HEADER_LEN + SNAPSHOT_SIZE_LEN + bytes.len());
    out.push(kind);
    out.extend_from_slice(&terminal.0.to_be_bytes());
    out.extend_from_slice(&chunk.to_be_bytes());
    if let Some((cols, rows)) = size {
        out.extend_from_slice(&cols.to_be_bytes());
        out.extend_from_slice(&rows.to_be_bytes());
    }
    out.extend_from_slice(bytes);
    out
}

/// Decodes one frame. Refuses a buffer shorter than its header and an unknown kind.
pub fn decode(buf: &[u8]) -> Result<Frame<'_>, DecodeError> {
    if buf.len() < HEADER_LEN {
        return Err(DecodeError::TooShort(buf.len()));
    }
    let u32_at = |i: usize| u32::from_be_bytes([buf[i], buf[i + 1], buf[i + 2], buf[i + 3]]);
    let terminal = TerminalId(u32_at(1));
    let chunk = u32_at(5);
    match buf[0] {
        KIND_OUTPUT => Ok(Frame::Output { terminal, chunk, bytes: &buf[HEADER_LEN..] }),
        KIND_SNAPSHOT => {
            if buf.len() < HEADER_LEN + SNAPSHOT_SIZE_LEN {
                return Err(DecodeError::TooShort(buf.len()));
            }
            let cols = u16::from_be_bytes([buf[9], buf[10]]);
            let rows = u16::from_be_bytes([buf[11], buf[12]]);
            Ok(Frame::Snapshot { terminal, chunk, cols, rows, bytes: &buf[HEADER_LEN + SNAPSHOT_SIZE_LEN..] })
        }
        other => Err(DecodeError::UnknownKind(other)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn output_round_trips() {
        let frame = Frame::Output { terminal: TerminalId(7), chunk: 42, bytes: b"hello\x1b[0m" };
        assert_eq!(decode(&encode(&frame)).unwrap(), frame);
    }

    #[test]
    fn snapshot_round_trips() {
        let frame =
            Frame::Snapshot {
                terminal: TerminalId(u32::MAX), chunk: 0, cols: 120, rows: 40, bytes: "é😀".as_bytes()
            };
        assert_eq!(decode(&encode(&frame)).unwrap(), frame);
    }

    #[test]
    fn empty_payloads_round_trip() {
        let output = Frame::Output { terminal: TerminalId(1), chunk: 1, bytes: b"" };
        assert_eq!(decode(&encode(&output)).unwrap(), output);
        let snapshot = Frame::Snapshot { terminal: TerminalId(1), chunk: 1, cols: 1, rows: 1, bytes: b"" };
        assert_eq!(decode(&encode(&snapshot)).unwrap(), snapshot);
    }

    /// The layout is the wire contract the TS client decodes; these bytes must not change without a protocol change.
    #[test]
    fn output_header_layout_is_fixed() {
        let bytes = encode(&Frame::Output { terminal: TerminalId(0x0102_0304), chunk: 0x0a0b_0c0d, bytes: b"xy" });
        assert_eq!(bytes, [0, 1, 2, 3, 4, 0x0a, 0x0b, 0x0c, 0x0d, b'x', b'y']);
    }

    #[test]
    fn snapshot_layout_is_fixed() {
        let frame =
            Frame::Snapshot { terminal: TerminalId(5), chunk: 0x0100_0000, cols: 0x0102, rows: 0x0304, bytes: b"z" };
        assert_eq!(encode(&frame), [1, 0, 0, 0, 5, 1, 0, 0, 0, 0x01, 0x02, 0x03, 0x04, b'z']);
    }

    #[test]
    fn short_frames_are_refused() {
        for n in 0..HEADER_LEN {
            assert_eq!(decode(&vec![0; n]), Err(DecodeError::TooShort(n)), "{n} bytes");
        }
        // A snapshot needs its size prefix too.
        for n in HEADER_LEN..HEADER_LEN + SNAPSHOT_SIZE_LEN {
            let mut buf = vec![0; n];
            buf[0] = 1;
            assert_eq!(decode(&buf), Err(DecodeError::TooShort(n)), "snapshot of {n} bytes");
        }
    }

    #[test]
    fn unknown_kinds_are_refused() {
        for kind in [2u8, 3, 0x7f, 0xff] {
            let mut buf = vec![0; HEADER_LEN + 8];
            buf[0] = kind;
            assert_eq!(decode(&buf), Err(DecodeError::UnknownKind(kind)));
        }
    }
}
