use std::os::unix::fs::PermissionsExt;

use super::*;

fn id() -> PluginId {
    PluginId("dev.example.notes".into())
}

const AT: Time = Time(1_766_031_567_000);

#[test]
fn the_log_rotates_at_1_mib() {
    let dir = tempfile::tempdir().unwrap();
    let logs = dir.path().join("plugins/logs");
    let mut log = PluginLog::open(&logs, &id()).unwrap();
    let line = "x".repeat(MAX_LINE);
    // About 4 KiB a line: 300 lines pass 1 MiB once.
    for i in 0..300 {
        log.write(AT, Some("p1"), Source::Stderr, &format!("{i:03}{line}"));
    }
    let now = std::fs::metadata(logs.join("dev.example.notes.log")).unwrap();
    let old = std::fs::metadata(logs.join("dev.example.notes.log.1")).unwrap();
    assert!(old.len() <= ROTATE_AT && old.len() > ROTATE_AT - 5000, "the older file is full: {}", old.len());
    assert!(now.len() < ROTATE_AT);
    assert_eq!(
        old.len() + now.len(),
        300 * ("2025-12-18T04:19:27.000Z p1 stderr ".len() + MAX_LINE + 1) as u64,
        "no line lost, none doubled"
    );
    assert_eq!(now.permissions().mode() & 0o777, 0o600);
    assert_eq!(std::fs::metadata(&logs).unwrap().permissions().mode() & 0o777, 0o700);
    // Rotating again replaces the older file: never more than two.
    for _ in 0..300 {
        log.write(AT, None, Source::Stderr, &line);
    }
    let names: Vec<_> = std::fs::read_dir(&logs).unwrap().map(|e| e.unwrap().file_name()).collect();
    assert_eq!(names.len(), 2, "{names:?}");
    // The tail reads across both, oldest first.
    let count = |p: &str| std::fs::read_to_string(logs.join(p)).unwrap().lines().count();
    let both = count("dev.example.notes.log.1") + count("dev.example.notes.log");
    let tail = log.tail(TAIL_MAX);
    assert_eq!(tail.len(), both);
    assert!(tail.first().unwrap().contains(" p1 stderr "), "the older file comes first");
    assert!(tail.last().unwrap().starts_with("2025-12-18T04:19:27.000Z app stderr x"));
}

#[test]
fn a_line_says_when_which_host_and_which_source() {
    let dir = tempfile::tempdir().unwrap();
    let mut log = PluginLog::open(dir.path(), &id()).unwrap();
    log.write(AT, Some("p1"), Source::Stderr, "plain");
    log.write(AT, None, Source::Log(Level::Warn), "careful");
    assert_eq!(
        log.tail(TAIL_DEFAULT),
        ["2025-12-18T04:19:27.000Z p1 stderr plain", "2025-12-18T04:19:27.000Z app log.warn careful"]
    );
    for i in 0..TAIL_MAX + 100 {
        log.write(AT, None, Source::Stderr, &i.to_string());
    }
    let tail = log.tail(5000);
    assert_eq!(tail.len(), TAIL_MAX, "at most 1000 lines");
    assert!(tail.last().unwrap().ends_with(" 1099"));
}

#[test]
fn control_characters_go_and_a_line_is_cut_at_4_kib() {
    assert_eq!(clean("a\tb\x1b[31mred\x07\r\nc\u{85}d"), "a\tb[31mredcd");
    let long = "é".repeat(MAX_LINE);
    let cut = clean(&long);
    assert_eq!(cut.len(), MAX_LINE, "cut on a character boundary");
    assert!(cut.chars().all(|c| c == 'é'));
}

#[test]
fn a_marked_line_is_the_plugins_own_log() {
    assert_eq!(parse(b"\x1e{\"level\":\"error\",\"text\":\"boom\"}"), (Source::Log(Level::Error), "boom".into()));
    assert_eq!(parse(b"\x1e{\"level\":\"loud\",\"text\":\"t\"}"), (Source::Log(Level::Info), "t".into()));
    assert_eq!(parse(b"\x1enot json"), (Source::Stderr, "not json".into()));
    assert_eq!(parse(b"just text"), (Source::Stderr, "just text".into()));
}

#[test]
fn stderr_splits_into_lines_whatever_its_pieces() {
    let mut lines = Lines::default();
    assert_eq!(lines.feed(b"one\ntw"), [b"one".to_vec()]);
    assert_eq!(lines.feed(b"o\n\nthree"), [b"two".to_vec()], "an empty line is no line");
    assert_eq!(lines.finish(), Some(b"three".to_vec()));
    assert_eq!(lines.finish(), None);
}

#[test]
fn a_line_with_no_end_holds_at_most_4_kib() {
    let mut lines = Lines::default();
    let mut got = Vec::new();
    for _ in 0..100 {
        got.extend(lines.feed(&[b'y'; 1000]));
    }
    assert_eq!(got.len(), 1);
    assert_eq!(got[0].len(), MAX_LINE + 4);
    assert!(lines.buf.is_empty());
    // The rest of that line is dropped; the next one is whole.
    assert_eq!(lines.feed(b"yyy\nnext\n"), [b"next".to_vec()]);
    assert_eq!(lines.finish(), None);
}

#[test]
fn a_link_at_the_logs_name_is_refused() {
    let dir = tempfile::tempdir().unwrap();
    std::os::unix::fs::symlink("/etc/passwd", dir.path().join("dev.example.notes.log")).unwrap();
    assert!(PluginLog::open(dir.path(), &id()).is_err());
    assert!(PluginLog::open(dir.path(), &PluginId("../x".into())).is_err());
}

#[test]
fn empty_lines_are_dropped() {
    let mut lines = Lines::default();
    assert!(lines.feed(b"\n\n\r\n\n").is_empty());
    assert_eq!(lines.feed(b"a\n\n\nb\r\n"), [b"a".to_vec(), b"b\r".to_vec()]);
}

/// A host logs at most LINES_PER_SEC lines a second; the rest are counted and said in one line when the next second
/// starts (or stderr ends).
#[test]
fn a_flood_is_cut_to_the_rate_and_the_drop_is_said() {
    let mut pump = Pump::default();
    let flood: Vec<u8> = (0..LINES_PER_SEC + 100).flat_map(|i| format!("l{i}\n").into_bytes()).collect();
    let first = pump.feed(AT, &flood);
    assert_eq!(first.len(), LINES_PER_SEC as usize);
    assert_eq!(first.last().unwrap(), &(Source::Stderr, format!("l{}", LINES_PER_SEC - 1)));
    assert!(pump.feed(AT.plus_ms(999), b"still\n").is_empty(), "the same second");
    let next = pump.feed(AT.plus_ms(1000), b"after\n");
    assert_eq!(
        next,
        [(Source::Agentloft, "101 stderr lines dropped (over 200 a second)".into()), (Source::Stderr, "after".into())]
    );
    // Dropped at the end are said at the end.
    pump.feed(AT.plus_ms(2000), &flood);
    assert_eq!(
        pump.finish(AT.plus_ms(2000)),
        [(Source::Agentloft, "100 stderr lines dropped (over 200 a second)".into())]
    );
}

/// One read's lines are one write: the same text as writing them one by one.
#[test]
fn a_batch_writes_its_lines_at_once() {
    let dir = tempfile::tempdir().unwrap();
    let mut log = PluginLog::open(dir.path(), &id()).unwrap();
    log.write_lines(AT, Some("p1"), &[(Source::Stderr, "a".into()), (Source::Log(Level::Warn), "b\x07".into())]);
    assert_eq!(
        log.tail(TAIL_DEFAULT),
        ["2025-12-18T04:19:27.000Z p1 stderr a", "2025-12-18T04:19:27.000Z p1 log.warn b"]
    );
}
