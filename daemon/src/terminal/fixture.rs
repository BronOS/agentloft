//! Recorded terminal sessions (`fixtures/terminal/*.rec`): what a program wrote, chunk by chunk as the pty gave it,
//! and where the terminal was resized. The fidelity harness replays them; they are recorded once and committed.
//!
//! Format: one line of JSON (the header), then records, each a kind byte (`o` output, `r` resize), a big-endian
//! `u32` length and the payload (the bytes; for a resize, `cols` and `rows` as big-endian `u16`).

use std::io;

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Header {
    pub cols: u16,
    pub rows: u16,
    pub argv: Vec<String>,
    /// How it was recorded and what it exercises.
    #[serde(default)]
    pub note: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Record {
    Output(Vec<u8>),
    Resize { cols: u16, rows: u16 },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Fixture {
    pub header: Header,
    pub records: Vec<Record>,
}

impl Fixture {
    pub fn encode(&self) -> Vec<u8> {
        let mut out = serde_json::to_vec(&self.header).expect("a header always serialises");
        out.push(b'\n');
        for record in &self.records {
            let (kind, payload) = match record {
                Record::Output(bytes) => (b'o', bytes.clone()),
                Record::Resize { cols, rows } => (b'r', [cols.to_be_bytes(), rows.to_be_bytes()].concat()),
            };
            out.push(kind);
            out.extend_from_slice(&(payload.len() as u32).to_be_bytes());
            out.extend_from_slice(&payload);
        }
        out
    }

    pub fn decode(bytes: &[u8]) -> io::Result<Fixture> {
        let bad = |what: &str| io::Error::new(io::ErrorKind::InvalidData, what.to_string());
        let newline = bytes.iter().position(|&b| b == b'\n').ok_or_else(|| bad("no header line"))?;
        let header: Header = serde_json::from_slice(&bytes[..newline]).map_err(|e| bad(&e.to_string()))?;
        let mut records = Vec::new();
        let mut rest = &bytes[newline + 1..];
        while !rest.is_empty() {
            if rest.len() < 5 {
                return Err(bad("a cut record header"));
            }
            let len = u32::from_be_bytes([rest[1], rest[2], rest[3], rest[4]]) as usize;
            let payload = rest.get(5..5 + len).ok_or_else(|| bad("a cut record"))?;
            records.push(match (rest[0], payload) {
                (b'o', bytes) => Record::Output(bytes.to_vec()),
                (b'r', &[c0, c1, r0, r1]) => {
                    Record::Resize { cols: u16::from_be_bytes([c0, c1]), rows: u16::from_be_bytes([r0, r1]) }
                }
                _ => return Err(bad("an unknown record")),
            });
            rest = &rest[5 + len..];
        }
        Ok(Fixture { header, records })
    }

    /// All the output, as one stream.
    pub fn output(&self) -> Vec<u8> {
        self.records
            .iter()
            .filter_map(|r| match r {
                Record::Output(b) => Some(b.as_slice()),
                Record::Resize { .. } => None,
            })
            .collect::<Vec<_>>()
            .concat()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_fixture_round_trips() {
        let fixture = Fixture {
            header: Header { cols: 80, rows: 24, argv: vec!["vim".into()], note: "n".into() },
            records: vec![
                Record::Output(b"\x1b[?1049h".to_vec()),
                Record::Resize { cols: 100, rows: 30 },
                Record::Output(b"x".to_vec()),
            ],
        };
        let bytes = fixture.encode();
        assert_eq!(Fixture::decode(&bytes).expect("decodes"), fixture);
        assert_eq!(fixture.output(), b"\x1b[?1049hx");
        assert!(Fixture::decode(&bytes[..bytes.len() - 1]).is_err());
    }
}
