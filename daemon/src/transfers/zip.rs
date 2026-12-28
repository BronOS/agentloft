//! A .zip, written as it is sent: nothing of it is held but the list of names at its end. The sizes of a file are told
//! after its bytes, so nothing is read twice. Without ZIP64: whoever writes keeps to 4 GiB and 65,535 entries (a
//! folder's limits are far below, `download`), and past them [`Zip`] fails instead of writing a broken file.

use std::io::{self, Read, Write};

use flate2::write::DeflateEncoder;
use flate2::{Compression, CrcWriter};

/// UTF-8 names; and the sizes come after the bytes.
const UTF8: u16 = 1 << 11;
const SIZES_AFTER: u16 = 1 << 3;
const DEFLATED: u16 = 8;
const STORED: u16 = 0;
/// 2.0: folders and deflate.
const NEEDS: u16 = 20;
/// Made on Unix, so the entries have a mode.
const UNIX: u16 = 3 << 8 | NEEDS;

/// What an entry is, beside its bytes.
#[derive(Debug, Clone, Copy)]
pub struct Meta {
    /// Read, write and execute alone.
    pub mode: u32,
    /// Seconds since 1970.
    pub modified: i64,
}

struct Entry {
    name: String,
    meta: Meta,
    folder: bool,
    at: u32,
    crc: u32,
    packed: u32,
    size: u32,
}

/// Counts what goes through.
struct Counted<W> {
    to: W,
    n: u64,
}

impl<W: Write> Write for Counted<W> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        let n = self.to.write(buf)?;
        self.n += n as u64;
        Ok(n)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.to.flush()
    }
}

pub struct Zip<W: Write> {
    out: Counted<W>,
    entries: Vec<Entry>,
}

fn small(n: u64) -> io::Result<u32> {
    u32::try_from(n).map_err(|_| io::Error::new(io::ErrorKind::FileTooLarge, "too big for a .zip"))
}

impl<W: Write> Zip<W> {
    pub fn new(out: W) -> Zip<W> {
        Zip { out: Counted { to: out, n: 0 }, entries: Vec::new() }
    }

    /// A folder, by its path from the top with `/` between the names.
    pub fn folder(&mut self, name: &str, meta: Meta) -> io::Result<()> {
        let entry = Entry { name: format!("{name}/"), meta, folder: true, at: 0, crc: 0, packed: 0, size: 0 };
        self.begin(entry)
    }

    /// A file with the bytes of `from`. An error of `from` is an error of the whole .zip: half an entry is in it.
    pub fn file(&mut self, name: &str, meta: Meta, from: &mut impl Read) -> io::Result<()> {
        self.begin(Entry { name: name.into(), meta, folder: false, at: 0, crc: 0, packed: 0, size: 0 })?;
        let before = self.out.n;
        // The fast level: a slower one costs far more time than it saves on any but a slow line.
        let mut packer = CrcWriter::new(DeflateEncoder::new(&mut self.out, Compression::fast()));
        let mut chunk = vec![0u8; 64 * 1024];
        let mut size = 0u64;
        loop {
            match from.read(&mut chunk) {
                Ok(0) => break,
                Ok(n) => {
                    packer.write_all(&chunk[..n])?;
                    size += n as u64;
                }
                Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
                Err(e) => return Err(e),
            }
        }
        let crc = packer.crc().sum();
        packer.into_inner().finish()?;
        let (packed, size) = (small(self.out.n - before)?, small(size)?);
        let mut after = Vec::with_capacity(16);
        after.extend(b"PK\x07\x08");
        after.extend([crc, packed, size].iter().flat_map(|n| n.to_le_bytes()));
        self.out.write_all(&after)?;
        let entry = self.entries.last_mut().expect("begun above");
        (entry.crc, entry.packed, entry.size) = (crc, packed, size);
        Ok(())
    }

    fn begin(&mut self, mut entry: Entry) -> io::Result<()> {
        if self.entries.len() >= usize::from(u16::MAX) - 1 || entry.name.len() > usize::from(u16::MAX) {
            return Err(io::Error::new(io::ErrorKind::FileTooLarge, "too much for a .zip"));
        }
        entry.at = small(self.out.n)?;
        let mut head = Vec::with_capacity(64 + entry.name.len());
        head.extend(b"PK\x03\x04");
        head.extend(NEEDS.to_le_bytes());
        entry.common(&mut head);
        head.extend(entry.name.as_bytes());
        head.extend(entry.time_extra());
        self.out.write_all(&head)?;
        self.entries.push(entry);
        Ok(())
    }

    /// Writes the list of the entries, which makes the file whole.
    pub fn finish(mut self) -> io::Result<W> {
        let start = small(self.out.n)?;
        for entry in &self.entries {
            let mut one = Vec::with_capacity(80 + entry.name.len());
            one.extend(b"PK\x01\x02");
            one.extend(UNIX.to_le_bytes());
            one.extend(NEEDS.to_le_bytes());
            entry.common(&mut one);
            // No comment, on the first disk, bytes of any kind.
            one.extend([0; 6]);
            let (kind, dos) = if entry.folder { (libc::S_IFDIR, 0x10) } else { (libc::S_IFREG, 0) };
            #[allow(clippy::unnecessary_cast)]
            let mode = kind as u32 | entry.meta.mode & 0o777;
            one.extend((mode << 16 | dos).to_le_bytes());
            one.extend(entry.at.to_le_bytes());
            one.extend(entry.name.as_bytes());
            one.extend(entry.time_extra());
            self.out.write_all(&one)?;
        }
        let size = small(self.out.n)? - start;
        let count = (self.entries.len() as u16).to_le_bytes();
        let mut end = Vec::with_capacity(22);
        end.extend(b"PK\x05\x06\0\0\0\0");
        end.extend(count);
        end.extend(count);
        end.extend(size.to_le_bytes());
        end.extend(start.to_le_bytes());
        end.extend([0, 0]);
        self.out.write_all(&end)?;
        self.out.flush()?;
        Ok(self.out.to)
    }
}

impl Entry {
    /// What the entry's own head and its line in the list say alike: from the flags to the length of the extra field.
    /// In a file's head its sizes are still 0.
    fn common(&self, to: &mut Vec<u8>) {
        let (flags, method) = if self.folder { (UTF8, STORED) } else { (UTF8 | SIZES_AFTER, DEFLATED) };
        let (date, time) = dos_time(self.meta.modified);
        for n in [flags, method, time, date] {
            to.extend(n.to_le_bytes());
        }
        for n in [self.crc, self.packed, self.size] {
            to.extend(n.to_le_bytes());
        }
        to.extend((self.name.len() as u16).to_le_bytes());
        to.extend((self.time_extra().len() as u16).to_le_bytes());
    }

    /// When it was changed, in seconds since 1970: the .zip's own time has no time zone.
    fn time_extra(&self) -> Vec<u8> {
        let Ok(at) = i32::try_from(self.meta.modified) else { return Vec::new() };
        let mut extra = b"UT\x05\x00\x01".to_vec();
        extra.extend(at.to_le_bytes());
        extra
    }
}

/// The date and the time as a .zip has them: this computer's own, from 1980 to 2107. What unpacks it and knows nothing of
/// [`Entry::time_extra`], a Mac above all, takes them for its own.
fn dos_time(unix: i64) -> (u16, u16) {
    // SAFETY: plain numbers and a pointer the call leaves alone, for all of which zero is a value.
    let mut tm: libc::tm = unsafe { std::mem::zeroed() };
    let at = unix as libc::time_t;
    // SAFETY: two valid pointers for the call's time; it writes nothing else.
    let known = !unsafe { libc::localtime_r(&at, &mut tm) }.is_null();
    dos(known.then_some([tm.tm_year + 1900, tm.tm_mon + 1, tm.tm_mday, tm.tm_hour, tm.tm_min, tm.tm_sec]))
}

/// What it cannot say is the nearest it can.
fn dos(at: Option<[libc::c_int; 6]>) -> (u16, u16) {
    let [year, month, day, hour, min, sec] = match at {
        Some(at) if at[0] > 2107 => [2107, 12, 31, 23, 59, 58],
        Some(at) if at[0] >= 1980 => at,
        _ => [1980, 1, 1, 0, 0, 0],
    };
    // A leap second is the one before it.
    let (date, time) = ((year - 1980) << 9 | month << 5 | day, hour << 11 | min << 5 | (sec.min(59) / 2));
    (date as u16, time as u16)
}

#[cfg(test)]
#[path = "zip_tests.rs"]
pub(super) mod tests;
