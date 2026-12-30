use std::os::unix::fs::{PermissionsExt, symlink};

use serde_json::{Value, json};

use super::*;
use crate::access::Identity;
use crate::handlers::files::tests::{Rig, rig};
use crate::viewers::testing::Conn;

impl Rig {
    /// A folder of the person's, outside the project, with what they drop.
    fn desktop(&self) -> PathBuf {
        let at = self.base.join("desktop");
        std::fs::create_dir_all(&at).unwrap();
        at
    }

    fn put_there(&self, files: &[(&str, &str)]) -> PathBuf {
        let at = self.desktop();
        for (name, text) in files {
            let file = at.join(name);
            std::fs::create_dir_all(file.parent().unwrap()).unwrap();
            std::fs::write(file, text).unwrap();
        }
        at
    }

    async fn drops(&self, c: &Conn, folder: &str, paths: &[&Path]) -> Result<Value, WireError> {
        let paths: Vec<_> = paths.iter().map(|p| p.to_str().unwrap()).collect();
        self.call(c, "files.copy", json!({"project": self.p.0, "folder": folder, "paths": paths})).await
    }

    async fn starts(&self, c: &Conn, begun: &Value, skip: &[u32], replace: &[u32]) -> Result<Value, WireError> {
        let params = json!({"upload": begun["upload"], "skip": skip, "replace": replace});
        self.call(c, "files.startCopy", params).await
    }

    async fn ends(&self, c: &Conn, begun: &Value) -> Vec<String> {
        let ended = self.call(c, "files.endUpload", json!({"upload": begun["upload"]})).await.unwrap();
        ended["files"].as_array().unwrap().iter().map(|f| f["path"].as_str().unwrap().to_string()).collect()
    }

    fn text(&self, path: &str) -> String {
        std::fs::read_to_string(self.base.join("project").join(path)).unwrap_or_else(|e| panic!("{path}: {e}"))
    }

    fn there(&self, path: &str) -> bool {
        self.base.join("project").join(path).symlink_metadata().is_ok()
    }
}

/// What the window hears of a copy, until it is over.
async fn over(c: &mut Conn) -> CopyData {
    loop {
        let told = c.event("files.copy.progress").await;
        let data: CopyData = serde_json::from_value(told).unwrap();
        if data.done {
            return data;
        }
    }
}

fn strings(v: &Value) -> Vec<&str> {
    v.as_array().unwrap().iter().map(|s| s.as_str().unwrap()).collect()
}

#[tokio::test]
async fn files_and_folders_dropped_in_the_app_are_copied_from_where_they_are() {
    let r = rig();
    let mut me = r.owner().by_ticket();
    let at = r.put_there(&[("one.txt", "one"), ("site/index.html", "<h1>"), ("site/css/a.css", "a{}"), ("empty", "")]);
    std::fs::set_permissions(at.join("site/index.html"), std::fs::Permissions::from_mode(0o755)).unwrap();
    std::fs::set_permissions(at.join("one.txt"), std::fs::Permissions::from_mode(0o400)).unwrap();
    std::fs::create_dir(at.join("site/no files")).unwrap();
    std::fs::create_dir_all(r.base.join("project/docs")).unwrap();
    let paths = [&*at.join("one.txt"), &*at.join("site"), &*at.join("empty")];
    let begun = r.drops(&me, "docs", &paths).await.unwrap();
    assert_eq!(strings(&begun["files"]), ["one.txt", "site/index.html", "site/css/a.css", "empty"]);
    assert_eq!((&begun["taken"], &begun["refused"], &begun["leftOut"]), (&json!([]), &json!([]), &json!(0)));
    assert_eq!(begun["sizes"], json!([3.0, 4.0, 3.0, 0.0]));
    assert!(!r.there("docs/one.txt"), "nothing is written before the person has answered");

    r.starts(&me, &begun, &[], &[]).await.unwrap();
    assert!(r.starts(&me, &begun, &[], &[]).await.is_err(), "once");
    let told = over(&mut me).await;
    assert_eq!((told.sent, told.total, told.failed.len(), told.error), (10.0, 10.0, 0, None));
    let there = r.ends(&me, &begun).await;
    assert_eq!(there, ["docs/one.txt", "docs/site/index.html", "docs/site/css/a.css", "docs/empty"]);
    assert_eq!(
        (r.text("docs/one.txt"), r.text("docs/site/css/a.css"), r.text("docs/empty")),
        ("one".into(), "a{}".into(), "".into())
    );
    let mode = |path: &str| r.base.join("project").join(path).metadata().unwrap().permissions().mode() & 0o777;
    assert_eq!(mode("docs/site/index.html") & 0o700, 0o700, "a program stays one");
    assert_eq!(mode("docs/one.txt"), 0o400, "and what was private stays private");
    assert!(!r.there("docs/site/no files"));
    assert!(r.d.temps_left().is_empty());
    assert_eq!(std::fs::read_to_string(at.join("site/index.html")).unwrap(), "<h1>", "a copy, not a move");
}

#[tokio::test]
async fn a_copy_follows_no_link_and_takes_no_git_folder() {
    let r = rig();
    let mut me = r.owner().by_ticket();
    let at = r.put_there(&[
        ("repo/a", "a"),
        ("repo/.git/config", "SECRET"),
        ("repo/deep/.GIT/x", "SECRET"),
        ("secret/key", "SECRET"),
        ("repo/.al-0123456789abcdef.tmp", "half"),
    ]);
    symlink(at.join("secret/key"), at.join("repo/key")).unwrap();
    symlink(at.join("secret"), at.join("repo/deep/folder")).unwrap();
    symlink("a", at.join("repo/b")).unwrap();
    symlink(at.join("secret/key"), at.join("link")).unwrap();
    let pipe = std::ffi::CString::new(at.join("repo/pipe").to_str().unwrap()).unwrap();
    // SAFETY: a C string.
    assert_eq!(unsafe { libc::mkfifo(pipe.as_ptr(), 0o600) }, 0);

    let paths = [&*at.join("repo"), &*at.join("link"), &*at.join("repo/.git"), &*at.join("gone")];
    let begun = r.drops(&me, "", &paths).await.unwrap();
    assert_eq!(strings(&begun["files"]), ["repo/a", "link", ".git", "gone"]);
    assert_eq!(begun["leftOut"], 4);
    let refused = json!([
        {"file": 1, "why": "it is a link: drop what it leads to"},
        {"file": 2, "why": "the .git folder is not copied"},
        {"file": 3, "why": "it is not there any more"},
    ]);
    assert_eq!(begun["refused"], refused);
    r.starts(&me, &begun, &[], &[]).await.unwrap();
    over(&mut me).await;
    assert_eq!(r.ends(&me, &begun).await, ["repo/a"]);
    assert_eq!(std::fs::read_dir(r.base.join("project/repo")).unwrap().count(), 1);

    // Nothing but links, or nothing at all, is said in words. `/` and a path of a page's making are no drop.
    std::fs::create_dir(at.join("links")).unwrap();
    symlink("a", at.join("links/b")).unwrap();
    std::fs::create_dir(at.join("nothing")).unwrap();
    for (name, why) in [("links", "it holds nothing but links"), ("nothing", "there are no files in it")] {
        assert_eq!(r.drops(&me, "", &[&at.join(name)]).await.unwrap_err().message, why);
    }
    for path in ["/", "desktop/one", "", "..", "/tmp/.."] {
        assert_eq!(r.drops(&me, "", &[Path::new(path)]).await.unwrap_err().code, ErrorCode::BadParams, "{path}");
    }
}

/// Between the look and the copy the disk may change: a file is copied whole, as it is by then, and through no link.
#[tokio::test]
async fn a_link_that_took_a_file_s_place_since_the_drop_is_not_followed() {
    let r = rig();
    let mut me = r.owner().by_ticket();
    let at =
        r.put_there(&[("d/link", "x"), ("d/in/deep", "x"), ("d/short", "long"), ("d/gone", "x"), ("d/log", "one")]);
    let secret = r.put_there(&[("secret/deep", "SECRET")]).join("secret");
    let begun = r.drops(&me, "", &[&at.join("d")]).await.unwrap();
    assert_eq!(strings(&begun["files"]), ["d/gone", "d/link", "d/log", "d/short", "d/in/deep"]);
    std::fs::remove_file(at.join("d/link")).unwrap();
    symlink(secret.join("deep"), at.join("d/link")).unwrap();
    std::fs::remove_dir_all(at.join("d/in")).unwrap();
    symlink(&secret, at.join("d/in")).unwrap();
    std::fs::write(at.join("d/short"), "s").unwrap();
    std::fs::remove_file(at.join("d/gone")).unwrap();
    std::fs::write(at.join("d/log"), "one and more").unwrap();
    r.starts(&me, &begun, &[], &[]).await.unwrap();
    let told = over(&mut me).await;
    let failed: Vec<_> = told.failed.iter().map(|f| (f.file, f.why.as_str())).collect();
    assert_eq!(failed, [(0, GONE), (1, GONE), (4, GONE)]);
    assert_eq!((told.sent, told.total), (told.total, 10.0), "as it was told at first");
    assert_eq!(r.ends(&me, &begun).await, ["d/log", "d/short"]);
    assert_eq!((r.text("d/log"), r.text("d/short")), ("one and more".into(), "s".into()));
    assert_eq!(std::fs::read_dir(r.base.join("project/d")).unwrap().count(), 2);
    assert!(r.d.temps_left().is_empty());
}

fn chmod(at: &Path, mode: u32) {
    std::fs::set_permissions(at, std::fs::Permissions::from_mode(mode)).unwrap();
}

fn mode_of(at: &Path) -> u32 {
    at.metadata().unwrap().permissions().mode() & 0o777
}

/// The app that a file comes from saves it again while the person thinks about the taken name: never a part of it goes
/// over the project's good file, and never with the permissions of the one before.
#[tokio::test]
async fn a_file_saved_anew_before_the_copy_is_copied_whole() {
    type Act = fn(&Path);
    let longer = "a longer text than it was";
    let acts: [(&str, &str, Act); 5] = [
        ("longer in place", longer, |at| std::fs::write(at, "a longer text than it was").unwrap()),
        ("saved by a rename", longer, |at| {
            std::fs::write(at.with_extension("new"), "a longer text than it was").unwrap();
            std::fs::rename(at.with_extension("new"), at).unwrap();
        }),
        ("shorter", "s", |at| std::fs::write(at, "s").unwrap()),
        ("touched only", "first", |at| File::open(at).unwrap().set_modified(std::time::UNIX_EPOCH).unwrap()),
        ("a private one as long", "PRIVE", |at| {
            std::fs::write(at.with_extension("new"), "PRIVE").unwrap();
            chmod(&at.with_extension("new"), 0o600);
            std::fs::rename(at.with_extension("new"), at).unwrap();
        }),
    ];
    for (what, text, act) in acts {
        for replace in [false, true] {
            let r = rig();
            let mut me = r.owner().by_ticket();
            let at = r.put_there(&[("report.pdf", "first")]).join("report.pdf");
            chmod(&at, 0o644);
            if replace {
                std::fs::write(r.base.join("project/report.pdf"), "good").unwrap();
            }
            let begun = r.drops(&me, "", &[&at]).await.unwrap();
            act(&at);
            r.starts(&me, &begun, &[], &[0]).await.unwrap();
            let told = over(&mut me).await;
            assert_eq!((told.sent, told.failed.len()), (5.0, 0), "{what}");
            assert_eq!(r.ends(&me, &begun).await, ["report.pdf"]);
            assert_eq!(r.text("report.pdf"), text, "{what}, replace {replace}");
            if !replace {
                let now = mode_of(&r.base.join("project/report.pdf"));
                assert_eq!(now & !mode_of(&at), 0, "{what}: no more open than it is now");
            }
        }
    }
}

/// One that changes under the read is read anew, and given up when that goes on: the project's own file stays.
#[tokio::test]
async fn a_file_that_changes_under_the_copy_is_read_anew_or_left() {
    for (always, longer) in [(false, false), (false, true), (true, true)] {
        let r = rig();
        let me = r.owner().by_ticket();
        let at = r.put_there(&[("a", "abcdef")]).join("a");
        std::fs::write(r.base.join("project/a"), "good").unwrap();
        let begun = r.drops(&me, "", &[&at]).await.unwrap();
        let (uploads, id) = (&r.s.transfers.uploads, begun["upload"].as_u64().unwrap() as u32);
        let upload = uploads.mine(me.caller.connection, id).unwrap();
        let item = &upload.items[0];
        item.replace.store(true, Ordering::Relaxed);
        let mut changes = 0;
        let from = item.from.as_ref().unwrap();
        let done = uploads.0.copy_one(&upload, item, from, &me.caller.outbox, &mut [0; 2], &mut |got| {
            if got == 2 && (always || changes == 0) {
                changes += 1;
                let text = if longer { format!("{changes} is longer than it was") } else { "ABC".into() };
                std::fs::write(&at, text).unwrap();
            }
        });
        let (want, text) = match (always, longer) {
            (true, _) => (Err(Why::Failed(CHANGED.into())), "good"),
            (_, true) => (Ok(()), "1 is longer than it was"),
            (_, false) => (Ok(()), "ABC"),
        };
        assert_eq!((done, changes), (want, if always { TRIES } else { 1 }));
        assert_eq!(r.text("a"), text);
        assert!(r.d.temps_left().is_empty());
        assert_eq!(
            std::fs::read_dir(r.base.join("project"))
                .unwrap()
                .flatten()
                .filter(|e| own_temp(&e.file_name().to_string_lossy()))
                .count(),
            0
        );
    }
}

/// Its permissions and its bytes are of one moment: a private text never comes with the ones of an open one before it.
#[tokio::test]
async fn a_file_made_private_under_the_copy_is_read_anew() {
    let r = rig();
    let me = r.owner().by_ticket();
    let at = r.put_there(&[("a", "abcdef")]).join("a");
    chmod(&at, 0o644);
    let begun = r.drops(&me, "", &[&at]).await.unwrap();
    let id = begun["upload"].as_u64().unwrap() as u32;
    let upload = r.s.transfers.uploads.mine(me.caller.connection, id).unwrap();
    let from = upload.items[0].from.as_ref().unwrap();
    let (file, mark) = from.open().unwrap();
    assert!(from.still(&file, &mark));
    // Also when the disk's clock shows nothing of it.
    lock_of(&from.now).as_mut().unwrap().1.mode ^= 0o004;
    assert!(!from.still(&file, &mark));
    let done =
        r.s.transfers.uploads.0.copy_one(&upload, &upload.items[0], from, &me.caller.outbox, &mut [0; 2], &mut |got| {
            if got == 2 && mode_of(&at) != 0o600 {
                chmod(&at, 0o600);
                std::fs::write(&at, "SECRET").unwrap();
            }
        });
    assert_eq!((done, r.text("a")), (Ok(()), "SECRET".into()));
    assert_eq!(mode_of(&r.base.join("project/a")), 0o600);
}

/// Replace keeps the permissions of the file that is replaced, as an upload does. A copy that gets a name of its own after
/// all, because that file is another one by then, keeps those it comes with.
#[tokio::test]
async fn a_copy_over_a_file_has_its_permissions_and_any_other_its_own() {
    type Act = fn(&Path);
    let acts: [(&str, Step, Act, &str); 5] = [
        ("nothing", Step::Made, |_| {}, "key"),
        ("deleted", Step::Made, |at| std::fs::remove_file(at).unwrap(), "key"),
        ("deleted at the last moment", Step::Ready, |at| std::fs::remove_file(at).unwrap(), "key"),
        ("saved anew", Step::Made, |at| std::fs::write(at, "theirs, later").unwrap(), "key (2)"),
        (
            "saved anew at the last moment",
            Step::Ready,
            |at| {
                std::fs::write(at.with_extension("new"), "theirs, later").unwrap();
                std::fs::rename(at.with_extension("new"), at).unwrap();
            },
            "key (2)",
        ),
    ];
    for (what, when, act, name) in acts {
        for (mine, theirs) in [(0o600, 0o644), (0o755, 0o600), (0o400, 0o644)] {
            let r = rig();
            let me = r.owner().by_ticket();
            let at = r.put_there(&[("key", "mine")]).join("key");
            let there = r.base.join("project/key");
            std::fs::write(&there, "theirs").unwrap();
            chmod(&at, mine);
            chmod(&there, theirs);
            let begun = r.drops(&me, "", &[&at]).await.unwrap();
            let (uploads, id) = (&r.s.transfers.uploads, begun["upload"].as_u64().unwrap() as u32);
            let upload = uploads.mine(me.caller.connection, id).unwrap();
            let item = &upload.items[0];
            item.replace.store(true, Ordering::Relaxed);
            item.from.as_ref().unwrap().open().unwrap();
            let done = uploads.0.take_in(&upload, item, &me.caller.outbox, 0, b"mine", &mut |step| {
                // Nobody else reads it before it is known whose permissions it gets.
                if matches!(step, Step::Filled | Step::Checked | Step::Ready) {
                    for (_, temp) in r.d.temps_left() {
                        assert_eq!(mode_of(&r.base.join("project").join(&temp.name)) & 0o077, 0, "{what} at {step:?}");
                    }
                }
                if step == when {
                    act(&there);
                }
            });
            assert_eq!(done.unwrap().path.as_deref(), Some(name), "{what}");
            let new = r.base.join("project").join(name);
            assert_eq!(std::fs::read_to_string(&new).unwrap(), "mine", "{what}");
            assert_eq!(
                mode_of(&new),
                if what == "nothing" { theirs } else { mine },
                "{what}, {mine:o} over {theirs:o}"
            );
        }
    }
}

/// A new file has its folder's group: what the source lets its own group do is not for that one.
#[tokio::test]
async fn a_copy_in_another_group_is_no_more_open_than_its_source() {
    let r = rig();
    let me = r.owner().by_ticket();
    let at = r.put_there(&[("a", "a")]).join("a");
    let begun = r.drops(&me, "", &[&at]).await.unwrap();
    let id = begun["upload"].as_u64().unwrap() as u32;
    let upload = r.s.transfers.uploads.mine(me.caller.connection, id).unwrap();
    let from = upload.items[0].from.as_ref().unwrap();
    for (mode, own, another) in [(0o640, 0o640, 0o600), (0o664, 0o664, 0o644), (0o750, 0o750, 0o700)] {
        chmod(&at, mode);
        let (new, _) = from.open().unwrap();
        from.keep_group(&new).unwrap();
        assert_eq!(mode_of(&at), own);
        lock_of(&from.now).as_mut().unwrap().1.group = 0x7fff_fff0;
        from.keep_group(&new).unwrap();
        assert_eq!(mode_of(&at), another);
    }
}

/// The system asks the person before it runs what came from the internet, by a mark on the file: a copy has it, and is none
/// without it.
#[cfg(target_os = "macos")]
#[tokio::test]
async fn a_copy_keeps_the_mark_of_the_internet_and_the_tags() {
    let name = |at: &Path| std::ffi::CString::new(at.to_str().unwrap()).unwrap();
    let tags = c"com.apple.metadata:_kMDItemUserTags";
    let get = |at: &Path, key: &std::ffi::CStr| {
        let mut value = vec![0u8; 200];
        // SAFETY: C strings, and a buffer of that size.
        let n = unsafe { libc::getxattr(name(at).as_ptr(), key.as_ptr(), value.as_mut_ptr().cast(), 200, 0, 0) };
        (n >= 0).then(|| String::from_utf8_lossy(&value[..n as usize]).into_owned())
    };
    let mark = "0083;65a0c1d2;Safari;A1B2C3D4-0000-4000-8000-000000000000";
    let r = rig();
    let mut me = r.owner().by_ticket();
    let at = r.put_there(&[("new.sh", "x"), ("old.sh", "x"), ("mine.sh", "x")]);
    for file in ["new.sh", "old.sh"] {
        for (key, value) in [(QUARANTINE, mark), (tags, "red")] {
            let file = name(&at.join(file));
            // SAFETY: C strings, and bytes of that length.
            let set = unsafe { libc::setxattr(file.as_ptr(), key.as_ptr(), value.as_ptr().cast(), value.len(), 0, 0) };
            assert_eq!(set, 0);
        }
    }
    chmod(&at.join("new.sh"), 0o500);
    std::fs::write(r.base.join("project/old.sh"), "theirs").unwrap();
    let paths = ["new.sh", "old.sh", "mine.sh"].map(|n| at.join(n));
    let begun = r.drops(&me, "", &paths.each_ref().map(|p| p.as_path())).await.unwrap();
    r.starts(&me, &begun, &[], &[1]).await.unwrap();
    assert_eq!(over(&mut me).await.failed.len(), 0);
    for file in ["new.sh", "old.sh"] {
        let copy = r.base.join("project").join(file);
        assert_eq!(r.text(file), "x");
        // The system may write its first field anew.
        let same = get(&copy, QUARANTINE).is_some_and(|m| m.ends_with(&mark[4..]));
        assert!(same, "{file}: {:?}", get(&copy, QUARANTINE));
        assert_eq!(get(&copy, tags).as_deref(), Some("red"), "{file}");
    }
    assert_eq!(get(&r.base.join("project/mine.sh"), QUARANTINE), None);
    // Where it cannot be kept, that is said.
    let null = File::options().write(true).open("/dev/null").unwrap();
    assert!(keep_quarantine(&File::open(at.join("new.sh")).unwrap(), &null).is_err());
    assert!(keep_quarantine(&File::open(at.join("mine.sh")).unwrap(), &null).is_ok());
}

/// The window gave up waiting, as when a Mac asks the person first whether agentloft may read there: nothing is taken on.
#[tokio::test]
async fn a_look_that_nobody_waits_for_takes_nothing_on() {
    let r = rig();
    let me = r.owner().by_ticket();
    let at = r.put_there(&[("a", "a")]).join("a");
    let into = || Into {
        root: r.base.join("project"),
        folder: RelPath::root(),
        what: For::Project(r.p.clone()),
        foreign: false,
        exact: false,
        may: Arc::new(|| true),
    };
    let paths = [at.to_str().unwrap().to_string()];
    let copy = |stop: &Stop| r.s.transfers.uploads.copy(me.caller.connection, into(), &paths, stop);
    let late = Stop::at(std::time::Instant::now());
    assert_eq!(copy(&late).unwrap_err().code, ErrorCode::Timeout);
    assert_eq!(r.s.transfers.uploads.count(), 0);
    copy(&Stop::at(std::time::Instant::now() + Duration::from_secs(60))).unwrap();
    assert_eq!(r.s.transfers.uploads.count(), 1);
}

/// What an upload says of others who wrote at the same moment is about uploading; of a copy, about dropping.
#[test]
fn a_copy_s_words_are_its_own() {
    assert!(Why::Crossed.wire().message.ends_with("upload it again"));
    assert!(said(Why::Crossed).ends_with("drop it again"));
    assert_eq!(said(Why::NoSpace), Why::NoSpace.wire().message);
}

#[tokio::test]
async fn a_taken_name_is_asked_about_as_an_upload_s_is() {
    let r = rig();
    let mut me = r.owner().by_ticket();
    let at = r.put_there(&[("a.md", "mine"), ("b.md", "mine"), ("c.md", "mine"), ("sub", "a file")]);
    std::fs::create_dir_all(r.base.join("project/sub")).unwrap();
    for name in ["a.md", "b.md", "c.md"] {
        std::fs::write(r.base.join("project").join(name), "theirs").unwrap();
    }
    let paths = ["a.md", "b.md", "c.md", "sub"].map(|n| at.join(n));
    let begun = r.drops(&me, "", &paths.each_ref().map(|p| p.as_path())).await.unwrap();
    let told = |n: u32, path, replace| json!({"files": [n], "path": path, "folder": false, "replace": replace});
    let taken = [told(0, "a.md", true), told(1, "b.md", true), told(2, "c.md", true), told(3, "sub", false)];
    assert_eq!(begun["taken"], json!(taken));
    // Replace of a folder is no answer there is: the file gets another name.
    r.starts(&me, &begun, &[2], &[0, 3, 99]).await.unwrap();
    assert_eq!(over(&mut me).await.total, 14.0);
    assert_eq!(r.ends(&me, &begun).await, ["a.md", "b (2).md", "sub (2)"]);
    let texts = ["a.md", "b.md", "b (2).md", "c.md", "sub (2)"].map(|n| r.text(n));
    assert_eq!(texts, ["mine", "theirs", "mine", "theirs", "a file"]);
}

/// A file or folder dropped where it is already: asked about, and never lost.
#[tokio::test]
async fn a_drop_from_the_project_itself_loses_nothing() {
    let r = rig();
    let mut me = r.owner().by_ticket();
    let project = r.base.join("project");
    std::fs::create_dir_all(project.join("sub")).unwrap();
    std::fs::write(project.join("sub/x"), "x").unwrap();
    let begun = r.drops(&me, "sub", &[&project.join("sub/x")]).await.unwrap();
    assert_eq!(begun["taken"].as_array().unwrap().len(), 1);
    r.starts(&me, &begun, &[], &[0]).await.unwrap();
    over(&mut me).await;
    assert_eq!((r.ends(&me, &begun).await, r.text("sub/x")), (vec!["sub/x".to_string()], "x".into()));
    // Into itself: once, not without end.
    let begun = r.drops(&me, "sub", &[&project.join("sub")]).await.unwrap();
    r.starts(&me, &begun, &[], &[]).await.unwrap();
    over(&mut me).await;
    assert_eq!(r.ends(&me, &begun).await, ["sub/sub/x"]);
}

#[tokio::test]
async fn a_copy_that_is_cancelled_or_whose_window_goes_leaves_nothing_half_done() {
    let r = rig();
    let at = r.put_there(&[("d/a", "a")]);
    let big = File::create(at.join("d/big")).unwrap();
    big.set_len(1 << 30).unwrap();
    for gone in [false, true] {
        let me = r.owner().by_ticket();
        let begun = r.drops(&me, "", &[&at.join("d")]).await.unwrap();
        r.starts(&me, &begun, &[], &[]).await.unwrap();
        let folder = r.base.join("project/d");
        let half = || {
            std::fs::read_dir(&folder)
                .into_iter()
                .flatten()
                .flatten()
                .any(|e| own_temp(&e.file_name().to_string_lossy()))
        };
        for _ in 0..3000 {
            if half() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
        assert!(half(), "it is under way");
        match gone {
            true => r.s.transfers.disconnected(me.caller.connection),
            false => assert_eq!(r.ends(&me, &begun).await, ["d/a"], "what is whole stays"),
        }
        for _ in 0..500 {
            if !gone || (r.s.transfers.uploads.count() == 0 && r.d.temps_left().is_empty()) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert!(!half() && r.d.temps_left().is_empty());
        assert_eq!(r.text("d/a"), "a");
        std::fs::remove_dir_all(&folder).unwrap();
        assert!(r.starts(&me, &begun, &[], &[]).await.is_err());
    }
}

/// What a crash leaves of a copy is an upload's, and goes at the next start.
#[tokio::test]
async fn a_crash_in_a_copy_leaves_nothing_after_the_next_start() {
    let r = rig();
    let me = r.owner().by_ticket();
    let at = r.put_there(&[("a.bin", "abcdef")]);
    let begun = r.drops(&me, "", &[&at.join("a.bin")]).await.unwrap();
    let uploads = &r.s.transfers.uploads;
    let upload = uploads.mine(me.caller.connection, begun["upload"].as_u64().unwrap() as u32).unwrap();
    // Half of it is written, and then nothing more ever happens.
    uploads.0.take_in(&upload, &upload.items[0], &me.caller.outbox, 0, b"abc", &mut |_| {}).unwrap();
    assert_eq!(r.d.temps_left().len(), 1);
    crate::files::save::sweep(&*r.s.transfers.fence, &*r.d, r.d.temps_left());
    assert!(r.d.temps_left().is_empty());
    let left = std::fs::read_dir(r.base.join("project")).unwrap().flatten();
    assert!(!left.into_iter().any(|e| own_temp(&e.file_name().to_string_lossy())));
}

#[tokio::test]
async fn a_copy_has_an_upload_s_limits() {
    let r = rig();
    let mut me = r.owner().by_ticket();
    let at = r.put_there(&[("ok", "x")]);
    File::create(at.join("huge")).unwrap().set_len(FILE_BYTES + 1).unwrap();
    let begun = r.drops(&me, "", &[&at.join("ok"), &at.join("huge")]).await.unwrap();
    assert_eq!(begun["refused"], json!([{"file": 1, "why": "a file is copied up to 2 GB"}]));
    r.starts(&me, &begun, &[], &[]).await.unwrap();
    over(&mut me).await;
    assert_eq!(r.ends(&me, &begun).await, ["ok"]);

    r.s.transfers.uploads.set_room(KEEP_FREE);
    let full = r.drops(&me, "", &[&at.join("ok")]).await.unwrap_err();
    assert_eq!(full.reason.as_deref(), Some("noSpace"));

    std::fs::create_dir(at.join("many")).unwrap();
    for n in 0..=UPLOAD_FILES_MAX {
        File::create(at.join(format!("many/{n}"))).unwrap();
    }
    let many = r.drops(&me, "", &[&at.join("many")]).await.unwrap_err();
    assert_eq!((many.code, many.reason.as_deref()), (ErrorCode::Refused, Some("tooBig")));
}

/// The path is the app's own word for what was dropped, so only its window on this computer may ask: no browser, no
/// `aloft`, no agent. And agentloft's own folder is no source, whoever asks.
#[tokio::test]
async fn only_the_app_s_window_copies_and_never_agentloft_s_own_files() {
    let r = rig();
    let at = r.put_there(&[("a", "a")]);
    let me = r.owner().by_ticket();
    for who in [r.owner(), Conn::new(&r.s, Identity::LocalShell, 7), r.agent(8), r.agent(9).by_ticket()] {
        let refused = r.drops(&who, "", &[&at.join("a")]).await.unwrap_err();
        assert_eq!(refused.code, ErrorCode::Refused, "{:?}", who.caller.identity);
    }
    let elsewhere = r.owner().by_ticket().elsewhere();
    let refused = r.drops(&elsewhere, "", &[&at.join("a")]).await.unwrap_err();
    assert_eq!(refused.reason.as_deref(), Some("notAllowed"), "the app on another computer");
    let begun = r.drops(&me, "", &[&at.join("a")]).await.unwrap();
    let another = Conn::new(&r.s, crate::state::owner(), 2).by_ticket();
    assert!(r.starts(&another, &begun, &[], &[]).await.is_err(), "another window's");
    // An upload is not started as a copy, and a copy takes no bytes from a window.
    let of = json!({"upload": begun["upload"], "file": 0});
    assert!(r.call(&me, "files.uploadFile", of).await.is_err());
    let files = json!([{"path": "n", "size": 1}]);
    let up = r.call(&me, "files.upload", json!({"project": r.p.0, "folder": "", "files": files})).await.unwrap();
    assert!(r.starts(&me, &up, &[], &[]).await.is_err());

    let into = |folder: &str| json!({"project": r.p.0, "folder": folder, "paths": [at.join("a")]});
    std::fs::create_dir_all(r.base.join("project/.git/hooks")).unwrap();
    for folder in [".git", ".git/hooks", "../desktop", "nowhere"] {
        assert!(r.call(&me, "files.copy", into(folder)).await.is_err(), "{folder}");
    }

    // The data folder, what is in it, by a link on the way too, and all that a folder above it has.
    std::fs::write(r.base.join("data/token"), "SECRET").unwrap();
    symlink(r.base.join("data"), at.join("way")).unwrap();
    for path in [r.base.join("data"), r.base.join("data/token"), at.join("way/token")] {
        let begun = r.drops(&me, "", &[&path]).await.unwrap();
        let refused = begun["refused"].as_array().unwrap();
        assert_eq!(refused.len(), 1, "{path:?}: {begun}");
        assert_eq!(refused[0]["why"], "agentloft does not copy from that folder", "{path:?}");
    }
    let above = r.drops(&me, "", &[&r.base]).await.unwrap();
    let files = strings(&above["files"]);
    assert!(files.iter().any(|f| f.ends_with("/desktop/a")), "{files:?}");
    assert!(!files.iter().any(|f| f.contains("/data") || f.contains("token")), "{files:?}");
    assert_eq!(above["leftOut"], 3, "it, and the two links");
}
