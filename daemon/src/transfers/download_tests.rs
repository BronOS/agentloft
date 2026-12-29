use std::os::unix::fs::{PermissionsExt, symlink};

use futures_util::StreamExt as _;
use serde_json::{Value, json};

use super::super::zip::tests::{tree, unpacked};
use super::*;
use crate::handlers::files::tests::{Rig, rig};
use crate::viewers::testing::{Conn, Got};

impl Rig {
    async fn download(&self, c: &Conn, path: &str) -> Result<(u32, String, String), WireError> {
        let got = self.call(c, "files.download", json!({"project": self.p.0, "path": path})).await?;
        let text = |key: &str| got[key].as_str().unwrap().to_string();
        Ok((got["download"].as_u64().unwrap() as u32, text("token"), text("name")))
    }
    async fn fetch(&self, token: &str) -> Option<Sending> {
        let taken = self.s.transfers.downloads.start(token, Place::Here)?;
        taken.send(self.s.transfers.fence.clone()).await
    }
    /// The whole body, or `None` when it breaks off.
    async fn whole(&self, c: &Conn, path: &str) -> Option<Vec<u8>> {
        let (_, token, _) = self.download(c, path).await.unwrap();
        axum::body::to_bytes(self.fetch(&token).await?.body, usize::MAX).await.ok().map(Into::into)
    }
    fn write(&self, path: &str, bytes: &[u8]) {
        let path = self.base.join("project").join(path);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, bytes).unwrap();
    }
    /// Until the thread of the last one has ended.
    async fn none_left(&self) {
        for _ in 0..200 {
            if self.s.transfers.downloads.count() == 0 {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("a download is left");
    }
}

/// How it ended, as its window was told.
async fn end_of(c: &mut Conn) -> Value {
    loop {
        if let Got::Event { topic, data, .. } = c.next().await
            && topic == "files.download.progress"
            && data["state"] != "running"
        {
            return data;
        }
    }
}

#[tokio::test]
async fn a_file_comes_whole_and_once() {
    let r = rig();
    let mut me = r.owner();
    let big: Vec<u8> = (0..3_000_000u32).map(|n| (n % 251) as u8).collect();
    r.write("sub/big.bin", &big);
    let (id, token, name) = r.download(&me, "sub/big.bin").await.unwrap();
    assert_eq!(name, "big.bin");
    assert!(r.s.transfers.downloads.start(&token, Place::Elsewhere).is_none(), "not through another door");
    let sending = r.fetch(&token).await.unwrap();
    assert_eq!((sending.name.as_str(), sending.length), ("big.bin", Some(3_000_000)));
    assert_eq!(axum::body::to_bytes(sending.body, usize::MAX).await.unwrap(), big);
    let done = end_of(&mut me).await;
    let want = json!({"download": id, "state": "done", "sent": 3_000_000.0, "total": 3_000_000.0, "leftOut": 0});
    assert_eq!(done, want);
    assert!(r.fetch(&token).await.is_none(), "once");
    r.write("empty", b"");
    assert_eq!(r.whole(&me, "empty").await.unwrap(), b"");
    r.none_left().await;
}

/// The body counts a chunk a moment after it took it. All of them taken is the end all the same; one left there is none.
#[tokio::test]
async fn one_that_was_taken_whole_is_never_said_to_be_cancelled() {
    let r = rig();
    for all in [true, false] {
        let (outbox, (to, mut from), (_stop, stop)) =
            (r.owner().caller.outbox.clone(), mpsc::channel(WAITING), watch::channel(None));
        let sent = tokio::task::spawn_blocking(move || {
            let data = DownloadData { total: 4.0, ..ended(1, &End::Cancelled, 0) };
            let (deadline, told) = (Instant::now() + LEAST_TIME, Instant::now());
            let mut sink =
                Sink { to, buf: Vec::new(), stop, outbox, deadline, sent: 0, gauge: Rc::default(), data, told };
            sink.write_all(b"text").unwrap();
            sink.last(&AtomicBool::new(false), &AtomicU64::new(0)).is_ok()
        });
        if all {
            assert_eq!(from.recv().await.unwrap(), &b"text"[..]);
        } else {
            drop(from);
        }
        assert_eq!(sent.await.unwrap(), all);
    }
}

/// The window keeps what is typed in a file under the file's own path, so it is told which one a link leads to.
#[tokio::test]
async fn a_download_by_a_link_names_the_file_itself() {
    let r = rig();
    let me = r.owner();
    r.write("docs/notes.md", b"text");
    symlink("docs/notes.md", r.base.join("project/alias.md")).unwrap();
    symlink("docs", r.base.join("project/d")).unwrap();
    for (asked, path) in [
        ("alias.md", "docs/notes.md"),
        ("d/notes.md", "docs/notes.md"),
        ("d", "docs"),
        ("docs/notes.md", "docs/notes.md"),
    ] {
        let got = r.call(&me, "files.download", json!({"project": r.p.0, "path": asked})).await.unwrap();
        assert_eq!(got["path"], path, "{asked}");
        // Only so many wait at once.
        r.call(&me, "files.cancelDownload", json!({"download": got["download"]})).await.unwrap();
    }
}

#[tokio::test]
async fn a_folder_comes_as_a_zip_without_git_and_links() {
    let r = rig();
    let mut me = r.owner();
    r.write("src/a.txt", b"one");
    r.write("src/deep/er/б.txt", &[7; 200_000]);
    r.write("src/deep/run.sh", b"#!/bin/sh\n");
    r.write("src/.git/config", b"SECRET");
    r.write("src/vendor/.GIT/config", b"SECRET");
    r.write("src/tree/.git", b"gitdir: SECRET");
    r.write("src/.gitignore", b"x");
    let src = r.base.join("project/src");
    std::fs::create_dir(src.join("empty")).unwrap();
    std::fs::set_permissions(src.join("deep/run.sh"), std::fs::Permissions::from_mode(0o755)).unwrap();
    // Out of the project, to a folder out of it, back up to itself, and to a file beside it.
    for (to, at) in [("../../elsewhere/secret", "out"), ("../../elsewhere", "dir"), ("..", "up"), ("a.txt", "same")] {
        symlink(to, src.join(at)).unwrap();
    }
    let (_, token, name) = r.download(&me, "src").await.unwrap();
    assert_eq!(name, "src.zip");
    let sending = r.fetch(&token).await.unwrap();
    assert_eq!(sending.length, None);
    let bytes = axum::body::to_bytes(sending.body, usize::MAX).await.unwrap();
    let done = end_of(&mut me).await;
    assert_eq!((&done["state"], &done["leftOut"]), (&json!("done"), &json!(4)), "{done}");
    let out = unpacked(&bytes);
    let all = tree(&out.path().join("out"));
    let names: Vec<&str> = all.keys().map(String::as_str).collect();
    let want = [
        "src",
        "src/.gitignore",
        "src/a.txt",
        "src/deep",
        "src/deep/er",
        "src/deep/er/б.txt",
        "src/deep/run.sh",
        "src/empty",
        "src/tree",
        "src/vendor",
    ];
    assert_eq!(names, want);
    assert_eq!(all["src/deep/er/б.txt"].as_deref(), Some(&[7; 200_000][..]));
    let mode = std::fs::metadata(out.path().join("out/src/deep/run.sh")).unwrap().permissions().mode();
    assert_eq!(mode & 0o777, 0o755);
}

/// What cannot be read is told, not dropped in silence, and does not end the rest.
#[tokio::test]
async fn what_cannot_be_read_is_left_out_and_counted() {
    let r = rig();
    let mut me = r.owner();
    for name in ["src/a", "src/no", "src/shut/b", "src/listed/c", "src/unseen"] {
        r.write(name, b"x");
    }
    let src = r.base.join("project/src");
    let set = |name: &str, mode| {
        std::fs::set_permissions(src.join(name), std::fs::Permissions::from_mode(mode)).unwrap();
    };
    set("no", 0);
    set("shut", 0);
    // Its names can be read, and nothing of what they name.
    set("listed", 0o400);
    // Only a Mac's access list hides from its owner what a file is.
    let mut left_out = 3;
    if cfg!(target_os = "macos") {
        let done = std::process::Command::new("/bin/chmod")
            .args(["+a", "everyone deny readattr"])
            .arg(src.join("unseen"))
            .status();
        assert!(done.unwrap().success());
        left_out += 1;
    } else {
        std::fs::remove_file(src.join("unseen")).unwrap();
    }
    let bytes = r.whole(&me, "src").await.unwrap();
    set("shut", 0o700);
    set("listed", 0o700);
    assert_eq!(end_of(&mut me).await["leftOut"], left_out);
    let names: Vec<String> = tree(&unpacked(&bytes).path().join("out")).into_keys().collect();
    assert_eq!(names, ["src", "src/a"]);
}

#[tokio::test]
async fn nothing_outside_is_downloaded() {
    let r = rig();
    let me = r.owner();
    let outside = r.base.join("elsewhere/secret").display().to_string();
    symlink("../elsewhere", r.base.join("project/way")).unwrap();
    r.write("own/.git/hooks/a", b"x");
    for path in ["../elsewhere/secret", "out", "way", "way/secret", "", ".", "/", "a\0b", "nope", "a.md/b"] {
        let e = r.download(&me, path).await.unwrap_err();
        assert!(!e.message.contains("SECRET"), "{path:?}: {e:?}");
    }
    for path in [outside.as_str(), "/etc/hosts", "/etc"] {
        assert_eq!(r.download(&me, path).await.unwrap_err().reason.as_deref(), Some("asksFolder"), "{path}");
    }
    // `.git` is no folder to download, nor is one in it.
    for path in ["own/.git", "own/.git/hooks"] {
        let e = r.download(&me, path).await.unwrap_err();
        assert_eq!(e.message, "the .git folder is not downloaded");
    }
    assert_eq!(r.s.transfers.downloads.count(), 0);
}

/// A folder the person allowed is as good as the project, until it is taken back: that ends what is on its way too.
#[tokio::test]
async fn an_allowed_folder_gives_until_it_is_taken_back() {
    let r = rig();
    let mut me = r.owner();
    let folder = r.base.join("elsewhere");
    std::fs::create_dir(folder.join("sub")).unwrap();
    std::fs::File::create(folder.join("big")).unwrap().set_len(20 << 20).unwrap();
    let at = |name: &str| folder.join(name).display().to_string();
    let params = json!({"project": r.p.0, "folder": folder, "change": false});
    r.call(&me, "folders.allow", params.clone()).await.unwrap();
    assert_eq!(r.whole(&me, &at("secret")).await.unwrap(), b"SECRET");
    assert_eq!(end_of(&mut me).await["state"], "done");
    assert!(r.whole(&me, &at("sub")).await.is_some());
    assert_eq!(end_of(&mut me).await["state"], "done");

    let (_, waits, _) = r.download(&me, &at("secret")).await.unwrap();
    let (_, runs, _) = r.download(&me, &at("big")).await.unwrap();
    let mut body = r.fetch(&runs).await.unwrap().body.into_data_stream();
    assert!(body.next().await.unwrap().is_ok());
    r.call(&me, "folders.forget", json!({"project": r.p.0, "folder": folder})).await.unwrap();
    assert!(r.fetch(&waits).await.is_none());
    assert!(body.next().await.unwrap().is_err(), "cut off, not one chunk more");
    for _ in 0..2 {
        let end = end_of(&mut me).await;
        assert_eq!((&end["state"], &end["error"]), (&json!("failed"), &json!("its folder may not be read any more")));
    }
    r.none_left().await;
}

/// Between the token and the fetch: the file is looked up again, by the same fence.
#[tokio::test]
async fn what_took_its_place_is_not_sent() {
    let r = rig();
    let mut me = r.owner();
    let project = r.base.join("project");
    for (path, swap) in [("a.md", "../elsewhere/secret"), ("dir", "../elsewhere")] {
        if path == "dir" {
            r.write("dir/x", b"x");
        }
        let (_, token, _) = r.download(&me, path).await.unwrap();
        std::fs::rename(project.join(path), project.join(format!("{path}.old"))).unwrap();
        symlink(swap, project.join(path)).unwrap();
        let sent = r.fetch(&token).await;
        if let Some(sent) = sent {
            // A folder is opened as it is read: then it breaks off with nothing in it.
            assert!(axum::body::to_bytes(sent.body, usize::MAX).await.is_err(), "{path}");
        }
        let end = end_of(&mut me).await;
        assert_eq!((&end["state"], &end["error"]), (&json!("failed"), &json!("it leads out of its folder now")));
    }
    r.none_left().await;
}

#[tokio::test]
async fn a_file_that_changes_on_the_way_never_arrives_whole() {
    let r = rig();
    let mut me = r.owner();
    r.write("big", &vec![1; 2 << 20]);
    let grow = |bytes: &[u8]| {
        let path = r.base.join("project/big");
        std::fs::OpenOptions::new().append(true).open(path).unwrap().write_all(bytes).unwrap();
    };
    // A log that only grows is what it was, up to there.
    let (_, token, _) = r.download(&me, "big").await.unwrap();
    let sending = r.fetch(&token).await.unwrap();
    grow(b"more");
    assert_eq!(axum::body::to_bytes(sending.body, usize::MAX).await.unwrap().len(), 2 << 20);
    assert_eq!(end_of(&mut me).await["state"], "done");
    let (_, token, _) = r.download(&me, "big").await.unwrap();
    let mut body = r.fetch(&token).await.unwrap().body.into_data_stream();
    assert!(body.next().await.unwrap().is_ok());
    r.write("big", b"short");
    let mut broken = false;
    while let Some(chunk) = body.next().await {
        broken = chunk.is_err();
    }
    assert!(broken);
    let end = end_of(&mut me).await;
    assert!(end["error"].as_str().unwrap().contains("changed while"), "{end}");
}

/// Half of a file never lies in a .zip that is said to be whole.
#[tokio::test]
async fn a_file_cut_short_on_the_way_breaks_its_zip() {
    let r = rig();
    let mut me = r.owner();
    // More than waits on the way, however well it packs.
    let noise: Vec<u8> = (0..8u32 << 20).map(|n| (n.wrapping_mul(2_654_435_761) >> 13) as u8).collect();
    for cut in [false, true] {
        r.write("dir/big", &noise);
        let (_, token, _) = r.download(&me, "dir").await.unwrap();
        let mut body = r.fetch(&token).await.unwrap().body.into_data_stream();
        assert!(body.next().await.unwrap().is_ok());
        if cut {
            let file = std::fs::OpenOptions::new().write(true).open(r.base.join("project/dir/big")).unwrap();
            file.set_len(100).unwrap();
        }
        let mut broken = false;
        while let Some(chunk) = body.next().await {
            broken = chunk.is_err();
        }
        assert_eq!(broken, cut);
        let end = end_of(&mut me).await;
        assert_eq!(end["state"], if cut { "failed" } else { "done" }, "{end}");
        assert_eq!(end["error"].as_str().is_some_and(|e| e.contains("changed while")), cut, "{end}");
    }
    r.none_left().await;
}

/// As above, for one that was cut in the moment between the walk's look and the read.
#[test]
fn a_file_shorter_than_the_walk_saw_it_breaks_its_zip() {
    let tmp = tempfile::tempdir().unwrap();
    let at = tmp.path().join("f");
    std::fs::write(&at, "abc").unwrap();
    let put = |size| {
        let (file, gauge) = (File::open(&at).unwrap(), Gauge { read: Cell::new(0), left_out: Cell::new(0) });
        zip_file(&mut Zip::new(Vec::new()), "f", Meta { mode: 0o600, modified: 0 }, &file, size, &gauge)
    };
    assert!(put(3).is_ok() && put(2).is_ok(), "one that grew is as long as it was");
    assert!(matches!(put(4), Err(End::Failed(why)) if why.contains("changed while")));
}

#[tokio::test]
async fn a_folder_has_its_limits() {
    let r = rig();
    let mut me = r.owner();
    let project = r.base.join("project");
    std::fs::create_dir_all(project.join("big/sub")).unwrap();
    let size = |name: &str, n| std::fs::File::create(project.join(name)).unwrap().set_len(n).unwrap();
    // All of it holes: they take no room on the disk.
    size("big/a", FOLDER_BYTES - 1);
    size("big/sub/b", 2);
    let e = r.download(&me, "big").await.unwrap_err();
    assert_eq!((e.code, e.reason.as_deref()), (ErrorCode::Refused, Some("tooBig")));
    assert!(e.message.contains("2 GB and 20,000 files"), "{}", e.message);
    // One file has no such limit.
    assert!(r.download(&me, "big/a").await.is_ok());
    size("big/sub/b", 1);
    let (id, token, _) = r.download(&me, "big").await.unwrap();
    // What grew since is over: the limit holds for what is sent, not only for what was counted.
    size("big/sub/c", 1);
    size("big/a", 1);
    size("big/sub/b", FOLDER_BYTES);
    let sent = r.fetch(&token).await.unwrap();
    assert!(axum::body::to_bytes(sent.body, usize::MAX).await.is_err());
    let end = end_of(&mut me).await;
    assert_eq!((&end["download"], &end["state"]), (&json!(id), &json!("failed")));

    std::fs::create_dir(project.join("many")).unwrap();
    for n in 0..FOLDER_FILES {
        std::fs::File::create(project.join(format!("many/{n}"))).unwrap();
    }
    let (many, _, _) = r.download(&me, "many").await.unwrap();
    r.s.transfers.downloads.cancel(me.id(), many);
    size("many/one more", 0);
    assert_eq!(r.download(&me, "many").await.unwrap_err().reason.as_deref(), Some("tooBig"));
}

#[tokio::test]
async fn so_many_at_once_and_no_more() {
    let r = rig();
    let mine: Vec<Conn> = (1..=3).map(|n| Conn::new(&r.s, crate::state::owner(), n)).collect();
    let mut last = 0;
    for _ in 0..PER_CONNECTION {
        last = r.download(&mine[0], "a.md").await.unwrap().0;
    }
    assert_eq!(r.download(&mine[0], "a.md").await.unwrap_err().code, ErrorCode::Limited);
    for _ in 0..PER_CONNECTION {
        r.download(&mine[1], "a.md").await.unwrap();
    }
    for _ in 0..AT_ONCE - 2 * PER_CONNECTION {
        r.download(&mine[2], "a.md").await.unwrap();
    }
    assert_eq!(r.download(&mine[2], "a.md").await.unwrap_err().code, ErrorCode::Limited, "over all windows");
    // Another window's is not its own to end.
    r.call(&mine[2], "files.cancelDownload", json!({"download": last})).await.unwrap();
    assert_eq!(r.s.transfers.downloads.count(), AT_ONCE);
    r.call(&mine[0], "files.cancelDownload", json!({"download": last})).await.unwrap();
    assert!(r.download(&mine[2], "a.md").await.is_ok());
    // One whose request never came makes room.
    let (downloads, out) = (Downloads::default(), &mine[0].caller.outbox);
    let wanted = Wanted {
        project: r.p.clone(),
        path: "a.md".into(),
        spot: Spot::inside(&r.base.join("project"), "a.md"),
        name: "a.md".into(),
        folder: false,
        size: 1,
        own: None,
    };
    let now = Instant::now();
    for _ in 0..PER_CONNECTION {
        downloads.begin(ConnectionId(1), out, wanted.clone(), now).unwrap();
    }
    assert!(downloads.begin(ConnectionId(1), out, wanted.clone(), now).is_err());
    assert!(downloads.begin(ConnectionId(1), out, wanted, now + TTL).is_ok());
}

/// Whatever ends it, the body breaks off at its next chunk, the thread ends, and the window hears why, if it is there.
#[tokio::test]
async fn a_download_under_way_ends_when_it_is_told_to() {
    for by in ["the person", "its device is removed", "its window goes", "the browser stops", "the project goes"] {
        let r = rig();
        let mut me = r.owner();
        std::fs::create_dir(r.base.join("project/dir")).unwrap();
        for name in ["big", "dir/big"] {
            std::fs::File::create(r.base.join("project").join(name)).unwrap().set_len(1 << 30).unwrap();
        }
        // Holes pack so well that a folder's first chunk would take its time.
        let noise: Vec<u8> = (0..4_000_000u64).map(|n| (n.wrapping_mul(0x9E37_79B9_7F4A_7C15) >> 57) as u8).collect();
        r.write("dir/a", &noise);
        let mut bodies = Vec::new();
        let mut ids = Vec::new();
        for path in ["big", "dir"] {
            let (id, token, _) = r.download(&me, path).await.unwrap();
            let mut body = r.fetch(&token).await.unwrap().body.into_data_stream();
            assert!(body.next().await.unwrap().is_ok(), "{by}");
            bodies.push(body);
            ids.push(id);
        }
        match by {
            "the person" => {
                for id in &ids {
                    r.call(&me, "files.cancelDownload", json!({"download": id})).await.unwrap();
                }
            }
            "its device is removed" => me.caller.outbox.close(4403.into(), "access removed"),
            "its window goes" => r.s.transfers.disconnected(me.id()),
            "the browser stops" => bodies.clear(),
            _ => r.s.transfers.downloads.taken_back(&r.p, |_| false),
        }
        for body in &mut bodies {
            assert!(body.next().await.unwrap().is_err(), "{by}");
            assert!(body.next().await.is_none(), "{by}");
        }
        r.none_left().await;
        if by != "its device is removed" {
            let want = if by == "the project goes" { "failed" } else { "cancelled" };
            for _ in 0..2 {
                assert_eq!(end_of(&mut me).await["state"], want, "{by}");
            }
        }
    }
}

/// A guest and an agent get none, and the one that asks is told nothing of the file.
#[tokio::test]
async fn a_guest_and_an_agent_get_none() {
    let r = rig();
    for who in [r.agent(5), Conn::new(&r.s, crate::state::guest(1), 6)] {
        for path in ["a.md", "nope"] {
            assert_eq!(r.download(&who, path).await.unwrap_err().code, ErrorCode::Refused);
        }
        let e = r.call(&who, "files.cancelDownload", json!({"download": 1})).await.unwrap_err();
        assert_eq!(e.code, ErrorCode::Refused);
    }
}

#[test]
fn a_name_holds_nothing_that_deceives() {
    use std::os::unix::ffi::OsStrExt as _;
    let of = |bytes: &[u8]| said(OsStr::from_bytes(bytes));
    assert_eq!(of("Отчёт 日本語 ✅.md".as_bytes()), "Отчёт 日本語 ✅.md");
    assert_eq!(of("a\r\nSet-Cookie: x".as_bytes()), "a__Set-Cookie_ x");
    assert_eq!(of("report\u{202E}fdp.exe".as_bytes()), "report_fdp.exe");
    assert_eq!(of(b"..\\..\\x"), ".._.._x");
    assert_eq!(of(b"a\xff\xfe.txt"), "a\u{FFFD}\u{FFFD}.txt");
    // A drive on Windows, and what it drops from a name's end.
    assert_eq!(of(b"C:"), "C_");
    assert_eq!(of(b"notes 12:30.md"), "notes 12_30.md");
    assert_eq!([of(b"a."), of(b"a "), of(b"..."), of(b".a b.c")], ["a_", "a_", ".._", ".a b.c"]);
}

#[test]
fn no_two_names_of_a_folder_are_alike() {
    let all = |names: &[&str]| -> Vec<(String, String)> {
        // One that ends in `/` is a folder, as far as the disk says so.
        let kinds = names.iter().map(|n| (n.trim_end_matches('/').into(), n.ends_with('/').then_some(Kind::Dir)));
        let said = said_all(kinds.collect());
        said.into_iter().map(|(n, s)| (n.into_string().unwrap(), s)).collect()
    };
    let is = |names: &[&str], want: &[(&str, &str)]| {
        let said = all(names);
        let said: Vec<(&str, &str)> = said.iter().map(|(n, s)| (n.as_str(), s.as_str())).collect();
        assert_eq!(said, want);
    };
    is(
        &["a_b", "a\tb", "a\nb", "a_b (2)", "z"],
        &[("a\tb", "a_b (3)"), ("a\nb", "a_b (4)"), ("a_b", "a_b"), ("a_b (2)", "a_b (2)"), ("z", "z")],
    );
    // The number of a folder stands after its whole name, and no name is too long for the disk that it is unpacked on.
    is(
        &["a.d/", "A.d/", "b.md", "B.md"],
        &[("A.d", "A.d"), ("B.md", "B.md"), ("a.d", "a.d (2)"), ("b.md", "b (2).md")],
    );
    let long = "x".repeat(251);
    let said = all(&[&format!("{long}.md"), &format!("{}.md", long.to_uppercase())]);
    assert_eq!(said[1].1, format!("{} (2).md", "x".repeat(248)));
    // Nor on a disk that takes two cases, or two spellings of one letter, for one name.
    is(
        &["readme.md", "README.md", "ReadMe (2).md", ".env", ".ENV"],
        &[
            (".ENV", ".ENV"),
            (".env", ".env (2)"),
            ("README.md", "README.md"),
            ("ReadMe (2).md", "ReadMe (2).md"),
            ("readme.md", "readme (3).md"),
        ],
    );
    is(&["\u{e9}", "e\u{301}"], &[("e\u{301}", "e\u{301}"), ("\u{e9}", "\u{e9} (2)")]);
    // A name that need not change keeps it.
    is(&["A:", "a_", "a."], &[("A:", "A_ (2)"), ("a.", "a_ (3)"), ("a_", "a_")]);
}

/// As many as a folder may have, all alike once they are cleaned: in the time of one look each.
#[test]
fn a_folder_of_names_that_clean_to_one_takes_no_longer() {
    let signs: Vec<char> =
        ('\u{200B}'..='\u{200F}').chain('\u{202A}'..='\u{202E}').chain('\u{2060}'..='\u{2064}').collect();
    let name = |mut n: usize| -> OsString {
        let mut name = String::new();
        for _ in 0..5 {
            name.push(signs[n % signs.len()]);
            n /= signs.len();
        }
        name.into()
    };
    let begun = std::time::Instant::now();
    let said = said_all((0..FOLDER_ENTRIES).map(|n| (name(n), None)).collect());
    assert!(begun.elapsed() < Duration::from_secs(15), "{:?}", begun.elapsed());
    let alike: HashSet<&str> = said.iter().map(|(_, said)| said.as_str()).collect();
    assert_eq!(alike.len(), FOLDER_ENTRIES);
    assert!(alike.contains("_____") && alike.contains(format!("_____ ({FOLDER_ENTRIES})").as_str()));
}

/// Names from the disk itself, unpacked again: each stays in its folder.
#[tokio::test]
async fn hostile_names_unpack_where_they_belong() {
    let r = rig();
    let me = r.owner();
    let odd = [
        "..\\up",
        "a\"b",
        "new\nline",
        "turn\u{202E}ed",
        "-rf",
        " lead",
        "col:on",
        "...",
        "a%2Fb",
        "C:/x",
        "end.",
        "end ",
    ];
    for name in odd {
        r.write(&format!("odd/{name}"), name.as_bytes());
    }
    let bytes = r.whole(&me, "odd").await.unwrap();
    let out = unpacked(&bytes);
    let here = tree(out.path());
    let beside: Vec<&str> = here.keys().map(String::as_str).filter(|n| !n.starts_with("out/odd")).collect();
    assert_eq!(beside, ["a.zip", "out"]);
    let all = tree(&out.path().join("out/odd"));
    // And the folder `C:` itself.
    assert_eq!(all.len(), odd.len() + 1);
    for (name, text) in [
        (".._up", "..\\up"),
        ("new_line", "new\nline"),
        ("turn_ed", "turn\u{202E}ed"),
        ("a\"b", "a\"b"),
        ("C_/x", "C:/x"),
        ("end_", "end "),
        ("end_ (2)", "end."),
    ] {
        assert_eq!(all[name].as_deref(), Some(text.as_bytes()), "{name}");
    }
}
