//! The watcher's tests: a real folder, real changes, the signals that come out.

use std::fs;
use std::time::Duration;

use tokio::time::timeout;

use super::*;
use crate::plugins::fence::{RelPath, Root};

fn tree() -> (tempfile::TempDir, Root) {
    let t = tempfile::tempdir().unwrap();
    fs::create_dir_all(t.path().join("root/sub/deeper")).unwrap();
    fs::create_dir_all(t.path().join("outside")).unwrap();
    let root = Root::open(&t.path().join("root"), true, vec![]).unwrap();
    (t, root)
}

/// The next signal, or a failure after 5 s.
async fn next(rx: &mut mpsc::Receiver<Signal>) -> Signal {
    timeout(Duration::from_secs(5), rx.recv()).await.expect("a signal within 5 s").expect("the watch is running")
}

/// Signals until one of `want` has been seen for every name in it; returns the events seen.
async fn events_until(rx: &mut mpsc::Receiver<Signal>, want: &[(Kind, &str)]) -> Vec<Event> {
    let mut seen = Vec::new();
    while !want.iter().all(|(k, n)| seen.iter().any(|e: &Event| meets(e.kind, *k) && e.name == *n)) {
        match next(rx).await {
            Signal::Events(e) => seen.extend(e),
            other => panic!("expected events, got {other:?}"),
        }
    }
    seen
}

/// Whether an event of kind `got` counts as the `want`ed one. FSEvents merges a path's flags over a short time, so on
/// macOS a write just after a create comes as created again; the kind never reaches the wire (a backend gets the name
/// and the entry as it is now), only the name does.
fn meets(got: Kind, want: Kind) -> bool {
    got == want || (cfg!(target_os = "macos") && want == Kind::Changed && got == Kind::Created)
}

/// Every files watch is a descriptor on the daemon's one inotify instance: 200 watches (more than a system may allow
/// instances to one user) add at most that one instance to the process's descriptors.
#[cfg(target_os = "linux")]
#[tokio::test]
async fn watches_share_one_inotify_instance() {
    let instances = || {
        fs::read_dir("/proc/self/fd")
            .unwrap()
            .filter_map(|e| fs::read_link(e.ok()?.path()).ok())
            .filter(|l| l.to_string_lossy() == "anon_inode:inotify")
            .count()
    };
    let before = instances();
    let (t, root) = tree();
    let mut watches = Vec::new();
    for i in 0..200 {
        fs::create_dir(t.path().join(format!("root/w{i}"))).unwrap();
        watches.push(start(&root, &RelPath::parse(&format!("w{i}")).unwrap()).unwrap());
    }
    assert!(instances() <= before + 1, "{} inotify instances, {before} before", instances());
    // They still work, each for its own folder, and two watches of one folder both hear it.
    let (_again, mut again) = start(&root, &RelPath::parse("w7").unwrap()).unwrap();
    assert_eq!(next(&mut again).await, Signal::Ready);
    let (_, rx7) = &mut watches[7];
    assert_eq!(next(rx7).await, Signal::Ready);
    fs::write(t.path().join("root/w7/x"), "").unwrap();
    events_until(rx7, &[(Kind::Created, "x")]).await;
    events_until(&mut again, &[(Kind::Created, "x")]).await;
    drop(watches);
    fs::write(t.path().join("root/w7/y"), "").unwrap();
    events_until(&mut again, &[(Kind::Created, "y")]).await;
}

/// A watched folder moved away ends its watch with `Gone`, and the kernel's watch on it is taken off too: the kernel
/// keeps a moved folder's watch, and the watch's own drop no longer finds it.
#[cfg(target_os = "linux")]
#[tokio::test]
async fn a_moved_watched_folder_leaves_no_kernel_watch() {
    let (t, root) = tree();
    let (watch, mut rx) = start(&root, &RelPath::parse("sub").unwrap()).unwrap();
    assert_eq!(next(&mut rx).await, Signal::Ready);
    let wd = watch._source.wd();
    assert!(linux::live().contains(&wd), "listed while it watches");
    fs::rename(t.path().join("root/sub"), t.path().join("moved")).unwrap();
    assert_eq!(last_signal(&mut rx).await, Some(Signal::Gone));
    assert!(!linux::live().contains(&wd), "the kernel's watch on the moved folder is taken off");
    drop(watch);
}

#[cfg(target_os = "linux")]
#[test]
fn fdinfo_lists_the_live_descriptors() {
    let info = "pos:\t0\nflags:\t02000000\nmnt_id:\t15\ninotify wd:3 ino:12 sdev:2a mask:fc6 ignored_mask:0\ninotify wd:1a ino:9 sdev:2a mask:fc6 ignored_mask:0\n";
    assert_eq!(linux::listed(info), [3, 26].into_iter().collect());
}

/// A watch whose source ends, for any reason, says so: `Gone`, never silence.
#[tokio::test]
async fn a_watch_whose_source_ends_says_gone() {
    let (raw_tx, raw_rx) = mpsc::channel(4);
    let (tx, mut rx) = mpsc::channel(16);
    let batcher = tokio::spawn(batch(raw_rx, Arc::default(), tx));
    assert_eq!(next(&mut rx).await, Signal::Ready);
    raw_tx.send(Raw::Name(Kind::Created, "a".into())).await.unwrap();
    drop(raw_tx);
    assert_eq!(next(&mut rx).await, Signal::Events(vec![Event { kind: Kind::Created, name: "a".into() }]));
    assert_eq!(next(&mut rx).await, Signal::Gone, "the batch in hand, then the end");
    batcher.await.unwrap();
}

/// The signals until the watch ends (or 5 s pass with none); the last one.
#[cfg(target_os = "linux")]
async fn last_signal(rx: &mut mpsc::Receiver<Signal>) -> Option<Signal> {
    let mut last = None;
    while let Ok(Some(s)) = timeout(Duration::from_secs(5), rx.recv()).await {
        last = Some(s);
    }
    last
}

/// A watched folder removed while the queue is full (more than 4,096 changes nobody has read yet): the `Gone` the
/// full queue could not take still comes, last. (About 9,000 kernel events: under the kernel's own queue.) Linux: there
/// the source ends with the folder; on macOS the next event says it again.
#[cfg(target_os = "linux")]
#[tokio::test]
async fn gone_survives_a_full_queue() {
    let (t, root) = tree();
    let (_watch, mut rx) = start(&root, &RelPath::parse("sub").unwrap()).unwrap();
    assert_eq!(next(&mut rx).await, Signal::Ready);
    let sub = t.path().join("root/sub");
    for i in 0..3000 {
        fs::write(sub.join(format!("f{i}")), "").unwrap();
    }
    fs::remove_dir_all(&sub).unwrap();
    assert_eq!(last_signal(&mut rx).await, Some(Signal::Gone));
}

/// A flood of changes while the folder is removed (enough to fill the kernel's own queue if its reader falls behind,
/// losing `IN_DELETE_SELF`): the watch still ends with `Gone`.
#[cfg(target_os = "linux")]
#[tokio::test]
async fn gone_survives_the_kernels_overflow() {
    let max: usize = fs::read_to_string("/proc/sys/fs/inotify/max_queued_events").unwrap().trim().parse().unwrap();
    assert!(max <= 65536, "max_queued_events {max}: too many files to make for this test");
    let (t, root) = tree();
    let (_watch, mut rx) = start(&root, &RelPath::parse("sub").unwrap()).unwrap();
    assert_eq!(next(&mut rx).await, Signal::Ready);
    let sub = t.path().join("root/sub");
    // Two events a file, and the reader does not run until this test awaits (one thread): the queue overflows.
    for i in 0..max / 2 + 100 {
        fs::write(sub.join(format!("f{i}")), "").unwrap();
    }
    fs::remove_dir_all(&sub).unwrap();
    assert_eq!(last_signal(&mut rx).await, Some(Signal::Gone));
}

#[tokio::test]
async fn a_watch_reports_its_folders_children_only() {
    let (t, root) = tree();
    let (_watch, mut rx) = start(&root, &RelPath::parse("sub").unwrap()).unwrap();
    assert_eq!(next(&mut rx).await, Signal::Ready);
    let sub = t.path().join("root/sub");
    fs::write(sub.join("deeper/inner.txt"), "not reported").unwrap();
    fs::write(sub.join("a.txt"), "1").unwrap();
    let seen = events_until(&mut rx, &[(Kind::Created, "a.txt")]).await;
    assert!(seen.iter().all(|e| e.name != "inner.txt"), "not recursive: {seen:?}");
    fs::write(sub.join("a.txt"), "2").unwrap();
    events_until(&mut rx, &[(Kind::Changed, "a.txt")]).await;
    fs::rename(sub.join("a.txt"), sub.join("b.txt")).unwrap();
    events_until(&mut rx, &[(Kind::Removed, "a.txt"), (Kind::Created, "b.txt")]).await;
    fs::remove_file(sub.join("b.txt")).unwrap();
    events_until(&mut rx, &[(Kind::Removed, "b.txt")]).await;
}

#[tokio::test]
async fn a_daemon_write_shows_as_its_file_only() {
    let (_t, root) = tree();
    let (_watch, mut rx) = start(&root, &RelPath::root()).unwrap();
    assert_eq!(next(&mut rx).await, Signal::Ready);
    let rel = RelPath::parse("note.md").unwrap();
    crate::plugins::files::write(
        &root,
        &rel,
        &mut &b"hello"[..],
        1 << 20,
        &crate::plugins::files::IfRevision::Any,
        false,
    )
    .unwrap();
    let seen = events_until(&mut rx, &[(Kind::Created, "note.md")]).await;
    assert!(seen.iter().all(|e| !e.name.starts_with(".al-")), "the temporary file is not reported: {seen:?}");
}

#[tokio::test]
async fn a_watch_through_a_link_watches_the_folder_inside() {
    let (t, root) = tree();
    std::os::unix::fs::symlink("sub", t.path().join("root/alias")).unwrap();
    std::os::unix::fs::symlink("../outside", t.path().join("root/out")).unwrap();
    assert_eq!(start(&root, &RelPath::parse("out").unwrap()).err(), Some(Refusal::Outside));
    assert!(RelPath::parse("../outside").is_err(), "a path that climbs never reaches the fence");
    fs::write(t.path().join("root/file"), "").unwrap();
    assert!(matches!(start(&root, &RelPath::parse("file").unwrap()).err(), Some(Refusal::NotDir)));
    assert_eq!(start(&root, &RelPath::parse("missing").unwrap()).err(), Some(Refusal::NotFound));
    let (_watch, mut rx) = start(&root, &RelPath::parse("alias").unwrap()).unwrap();
    assert_eq!(next(&mut rx).await, Signal::Ready);
    fs::write(t.path().join("root/sub/x"), "").unwrap();
    events_until(&mut rx, &[(Kind::Created, "x")]).await;
}

#[tokio::test]
async fn a_watched_folder_removed_or_moved_away_ends_the_watch() {
    let (t, root) = tree();
    let (_watch, mut rx) = start(&root, &RelPath::parse("sub/deeper").unwrap()).unwrap();
    assert_eq!(next(&mut rx).await, Signal::Ready);
    fs::rename(t.path().join("root/sub/deeper"), t.path().join("outside/deeper")).unwrap();
    assert_eq!(next(&mut rx).await, Signal::Gone);
    fs::write(t.path().join("outside/deeper/after"), "").unwrap();
    assert_eq!(timeout(Duration::from_secs(5), rx.recv()).await.unwrap(), None, "nothing from outside, then the end");

    let (_watch, mut rx) = start(&root, &RelPath::parse("sub").unwrap()).unwrap();
    assert_eq!(next(&mut rx).await, Signal::Ready);
    fs::remove_dir(t.path().join("root/sub")).unwrap();
    loop {
        match next(&mut rx).await {
            Signal::Gone => break,
            Signal::Events(_) => {}
            other => panic!("{other:?}"),
        }
    }
}

#[tokio::test]
async fn a_watch_overflow_asks_for_a_list() {
    let (t, root) = tree();
    let (_watch, mut rx) = start(&root, &RelPath::parse("sub").unwrap()).unwrap();
    assert_eq!(next(&mut rx).await, Signal::Ready);
    // Nobody reads `rx` while these are made: the signals wait, the raw queue fills behind them, and changes are lost.
    for i in 0..(RAW_QUEUE + BATCH_NAMES + 100) {
        fs::write(t.path().join(format!("root/sub/f{i}")), "").unwrap();
    }
    let mut overflowed = false;
    while let Ok(Some(s)) = timeout(Duration::from_secs(2), rx.recv()).await {
        match s {
            Signal::Overflow => overflowed = true,
            Signal::Events(e) => assert!(e.len() <= BATCH_NAMES),
            other => panic!("{other:?}"),
        }
    }
    assert!(overflowed, "too many changes become a list-again signal");
}

#[tokio::test]
async fn a_dropped_watch_holds_nothing() {
    let (t, root) = tree();
    let (watch, mut rx) = start(&root, &RelPath::parse("sub").unwrap()).unwrap();
    assert_eq!(next(&mut rx).await, Signal::Ready);
    let held = watch.holds();
    assert!(held.upgrade().is_some());
    drop(watch);
    assert_eq!(timeout(Duration::from_secs(5), rx.recv()).await.unwrap(), None, "the signals end");
    fs::write(t.path().join("root/sub/after"), "").unwrap();
    timeout(Duration::from_secs(5), async {
        while held.upgrade().is_some() {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("the reader and what it holds open are dropped");
}

#[test]
fn own_temp_names_are_exact() {
    use crate::plugins::files::own_temp;
    assert!(own_temp(".al-0123456789abcdef.tmp"));
    for name in
        [".al-.tmp", ".al-0123456789abcdeg.tmp", "al-0123456789abcdef.tmp", ".al-0123456789abcdef.tmpx", "x.tmp"]
    {
        assert!(!own_temp(name), "{name}");
    }
}

#[test]
fn the_signals_on_the_wire() {
    let (t, root) = tree();
    fs::write(t.path().join("root/sub/a"), "").unwrap();
    let sub = RelPath::parse("sub").unwrap();
    assert_eq!(Signal::Ready.wire(&root, &sub), [serde_json::json!({"ready": true})]);
    assert_eq!(Signal::Gone.wire(&root, &sub), [serde_json::json!({"gone": true})]);
    assert_eq!(Signal::Overflow.wire(&root, &sub), [serde_json::json!({"overflow": true})]);
    let e = Signal::Events(vec![
        Event { kind: Kind::Created, name: "a".into() },
        Event { kind: Kind::Removed, name: "b".into() },
    ]);
    let got = e.wire(&root, &sub);
    assert_eq!(got.len(), 2, "one signal per name");
    assert_eq!(got[0]["change"]["entry"]["kind"], "file");
    assert_eq!(got[1], serde_json::json!({"change": {"name": "b"}}));
}

#[test]
fn a_change_carries_the_entry_as_it_is_now() {
    let (t, root) = tree();
    fs::write(t.path().join("root/sub/here.txt"), "four").unwrap();
    std::os::unix::fs::symlink("../../outside", t.path().join("root/sub/out")).unwrap();
    let events = [
        Event { kind: Kind::Created, name: "here.txt".into() },
        Event { kind: Kind::Created, name: "gone.txt".into() },
        Event { kind: Kind::Created, name: "out".into() },
        Event { kind: Kind::Changed, name: "deeper".into() },
    ];
    let got = changes(&root, &RelPath::parse("sub").unwrap(), &events);
    let entry = |i: usize| got[i].entry.as_ref().map(|e| (e.kind, e.size, e.link));
    use agentloft_protocol::FileKind;
    assert_eq!(entry(0), Some((FileKind::File, 4.0, None)));
    assert_eq!(entry(1), None, "a name that is not there has no entry, whatever the kernel said");
    assert_eq!(entry(2).map(|e| e.0), Some(FileKind::Link), "a link out is shown as a link, never followed");
    assert_eq!(entry(3).map(|e| e.0), Some(FileKind::Dir));
    assert!(got.iter().zip(&events).all(|(c, e)| c.name == e.name));
}
