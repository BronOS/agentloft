use std::process::Command;

use super::*;

const PLAIN: Meta = Meta { mode: 0o644, modified: 1_798_243_200 };

fn sample() -> Vec<u8> {
    let mut zip = Zip::new(Vec::new());
    zip.folder("top", Meta { mode: 0o755, ..PLAIN }).unwrap();
    zip.file("top/a.txt", PLAIN, &mut &b"one\ntwo\n"[..]).unwrap();
    zip.file("top/run.sh", Meta { mode: 0o755, ..PLAIN }, &mut &b"#!/bin/sh\n"[..]).unwrap();
    zip.folder("top/Папка", Meta { mode: 0o700, ..PLAIN }).unwrap();
    zip.file("top/Папка/日本語 é ✅.md", PLAIN, &mut &b""[..]).unwrap();
    // More than one chunk, and nothing to gain by packing it.
    let noise: Vec<u8> = (0..200_000u32).map(|n| (n.wrapping_mul(2_654_435_761) >> 13) as u8).collect();
    zip.file("top/noise.bin", PLAIN, &mut &noise[..]).unwrap();
    zip.finish().unwrap()
}

/// Everything in `dir`, by its path: a folder is `None`.
pub(crate) fn tree(dir: &std::path::Path) -> std::collections::BTreeMap<String, Option<Vec<u8>>> {
    let mut all = std::collections::BTreeMap::new();
    let mut left = vec![dir.to_path_buf()];
    while let Some(at) = left.pop() {
        for entry in std::fs::read_dir(at).unwrap() {
            let path = entry.unwrap().path();
            // A Mac's own disk may spell a name with its marks apart.
            let name = icu_normalizer::ComposingNormalizerBorrowed::new_nfc()
                .normalize(path.strip_prefix(dir).unwrap().to_str().unwrap())
                .into_owned();
            let bytes = path.is_file().then(|| std::fs::read(&path).unwrap());
            if bytes.is_none() {
                left.push(path);
            }
            all.insert(name, bytes);
        }
    }
    all
}

/// Unpacks `bytes` with the tools a person has: they must find nothing wrong, and all agree.
pub(crate) fn unpacked(bytes: &[u8]) -> tempfile::TempDir {
    let dir = tempfile::tempdir().unwrap();
    let zip = dir.path().join("a.zip");
    std::fs::write(&zip, bytes).unwrap();
    let run = |program: &str, args: &[&str]| {
        let done = Command::new(program).args(args).current_dir(dir.path()).env("LC_ALL", "en_US.UTF-8").output();
        let done = done.unwrap_or_else(|e| panic!("{program}: {e}"));
        let said = String::from_utf8_lossy(&done.stdout).into_owned() + &String::from_utf8_lossy(&done.stderr);
        assert!(done.status.success(), "{program}: {said}");
    };
    run("unzip", &["-t", "a.zip"]);
    if cfg!(target_os = "macos") {
        run("ditto", &["-x", "-k", "a.zip", "out"]);
    } else {
        run("unzip", &["-q", "a.zip", "-d", "out"]);
    }
    dir
}

#[test]
fn the_system_s_own_tools_open_it() {
    let dir = unpacked(&sample());
    let out = dir.path().join("out");
    let all = tree(&out);
    let names: Vec<&str> = all.keys().map(String::as_str).collect();
    let want = ["top", "top/a.txt", "top/noise.bin", "top/run.sh", "top/Папка", "top/Папка/日本語 é ✅.md"];
    assert_eq!(names, want);
    assert_eq!(all["top/a.txt"].as_deref(), Some(&b"one\ntwo\n"[..]));
    assert_eq!(all["top/noise.bin"].as_ref().unwrap().len(), 200_000);
    use std::os::unix::fs::{MetadataExt, PermissionsExt};
    let meta = |name: &str| std::fs::metadata(out.join(name)).unwrap();
    assert_eq!(meta("top/run.sh").permissions().mode() & 0o777, 0o755);
    assert_eq!(meta("top/a.txt").permissions().mode() & 0o777, 0o644);
    assert_eq!(meta("top/a.txt").mtime(), PLAIN.modified, "to the second, in any time zone");
}

#[test]
fn an_empty_one_is_whole() {
    assert_eq!(Zip::new(Vec::new()).finish().unwrap(), [b"PK\x05\x06".as_slice(), &[0; 18]].concat());
}

#[test]
fn the_date_is_the_calendar_s() {
    let said = |at| {
        let (date, time) = dos(at);
        [1980 + (date >> 9), date >> 5 & 15, date & 31, time >> 11, time >> 5 & 63, (time & 31) * 2]
    };
    assert_eq!(said(Some([2026, 12, 26, 14, 5, 7])), [2026, 12, 26, 14, 5, 6]);
    assert_eq!(said(Some([1999, 1, 2, 3, 4, 60])), [1999, 1, 2, 3, 4, 58]);
    assert_eq!(said(Some([1970, 5, 6, 7, 8, 9])), [1980, 1, 1, 0, 0, 0]);
    assert_eq!(said(None), [1980, 1, 1, 0, 0, 0]);
    assert_eq!(said(Some([2110, 1, 1, 0, 0, 0])), [2107, 12, 31, 23, 59, 58]);
}

/// Past what a plain .zip can say it fails; it never writes a file that does not open.
#[test]
fn past_its_limits_it_fails() {
    let mut zip = Zip::new(std::io::sink());
    zip.out.n = u64::from(u32::MAX) + 1;
    assert_eq!(zip.folder("a", PLAIN).unwrap_err().kind(), io::ErrorKind::FileTooLarge);
    let mut zip = Zip::new(std::io::sink());
    for n in 0..65_534 {
        zip.folder(&n.to_string(), PLAIN).unwrap();
    }
    assert_eq!(zip.folder("one more", PLAIN).unwrap_err().kind(), io::ErrorKind::FileTooLarge);
}

#[test]
fn a_file_that_cannot_be_read_to_its_end_is_told() {
    struct Bad;
    impl Read for Bad {
        fn read(&mut self, _: &mut [u8]) -> io::Result<usize> {
            Err(io::Error::other("the disk is gone"))
        }
    }
    assert_eq!(Zip::new(Vec::new()).file("a", PLAIN, &mut Bad).unwrap_err().to_string(), "the disk is gone");
}
