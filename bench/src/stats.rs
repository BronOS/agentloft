//! The numbers: percentiles, and the keys the echo measure types with the output they must produce.

use std::time::Duration;

/// The `p`-th percentile (0 < p <= 100) by nearest rank: the smallest sample at or above p percent of them.
pub fn percentile(samples: &[Duration], p: f64) -> Option<Duration> {
    let mut sorted = samples.to_vec();
    sorted.sort();
    let rank = ((p / 100.0) * sorted.len() as f64).ceil() as usize;
    sorted.get(rank.max(1) - 1).copied()
}

pub fn ms(d: Duration) -> f64 {
    d.as_secs_f64() * 1000.0
}

/// A newline every this many keys.
pub const LINE_KEYS: usize = 64;

/// The `index`-th key typed (from 0): a newline every [`LINE_KEYS`] keys, else the letters a to z in turn.
pub fn key(index: usize) -> u8 {
    if (index + 1).is_multiple_of(LINE_KEYS) {
        b'\r'
    } else {
        let letters = index - (index + 1) / LINE_KEYS;
        b'a' + (letters % 26) as u8
    }
}

/// What `cat` on a pty shows for the keys typed: the pty echoes each key at once (Enter as CR LF), and `cat` writes
/// each finished line back. Tracks where the echo of the last key ends and where the whole output ends.
#[derive(Debug, Default)]
pub struct EchoModel {
    pub expected: Vec<u8>,
    line: Vec<u8>,
}

impl EchoModel {
    /// Types `key`; returns the output length that holds its echo, and the length once `cat` answered too.
    pub fn type_key(&mut self, key: u8) -> (usize, usize) {
        if key == b'\r' {
            self.expected.extend_from_slice(b"\r\n");
            let echoed = self.expected.len();
            self.expected.append(&mut self.line);
            self.expected.extend_from_slice(b"\r\n");
            (echoed, self.expected.len())
        } else {
            self.expected.push(key);
            self.line.push(key);
            (self.expected.len(), self.expected.len())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn percentiles_are_nearest_rank() {
        let samples: Vec<Duration> = (1..=1000).map(Duration::from_millis).collect();
        assert_eq!(percentile(&samples, 99.0), Some(Duration::from_millis(990)));
        assert_eq!(percentile(&samples, 50.0), Some(Duration::from_millis(500)));
        assert_eq!(percentile(&samples, 100.0), Some(Duration::from_millis(1000)));
        assert_eq!(percentile(&[], 99.0), None);
        assert_eq!(percentile(&[Duration::from_millis(7)], 99.0), Some(Duration::from_millis(7)));
    }

    #[test]
    fn keys_cycle_the_letters_with_a_newline_every_64() {
        let keys: Vec<u8> = (0..130).map(key).collect();
        assert_eq!(&keys[..3], b"abc");
        assert_eq!(keys[26], b'a');
        assert_eq!(keys[63], b'\r');
        assert_eq!(keys[64], b'a' + (63 % 26) as u8, "the letters go on where they stopped");
        assert_eq!(keys[127], b'\r');
        assert_eq!(keys.iter().filter(|&&k| k == b'\r').count(), 2);
    }

    #[test]
    fn the_model_has_the_echo_then_cats_line() {
        let mut m = EchoModel::default();
        assert_eq!(m.type_key(b'a'), (1, 1));
        assert_eq!(m.type_key(b'b'), (2, 2));
        assert_eq!(m.type_key(b'\r'), (4, 8));
        assert_eq!(m.expected, b"ab\r\nab\r\n");
    }
}
