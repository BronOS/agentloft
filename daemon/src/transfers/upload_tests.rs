use std::collections::BTreeMap;
use std::os::unix::fs::{MetadataExt, PermissionsExt, symlink};
use std::path::Path;

use agentloft_protocol::is_invisible;
use proptest::prelude::*;
use serde_json::{Value, json};

use super::*;
use crate::files::save::plain_disk;
use crate::handlers::files::tests::{Rig, rig};
use crate::viewers::testing::Conn;

/// An upload under way: its number, and a token for each of its files.
struct Under {
    id: u32,
    taken: Value,
    held: Vec<Held<(u32, u32)>>,
}

impl Rig {
    fn project(&self) -> PathBuf {
        self.base.join("project")
    }

    async fn begin(&self, c: &Conn, folder: &str, files: &[(&str, usize)]) -> Result<Value, WireError> {
        let files: Vec<Value> = files.iter().map(|(path, size)| json!({"path": path, "size": size})).collect();
        self.call(c, "files.upload", json!({"project": self.p.0, "folder": folder, "files": files})).await
    }

    async fn piece_token(
        &self,
        c: &Conn,
        upload: u32,
        file: usize,
        replace: bool,
    ) -> Result<Held<(u32, u32)>, WireError> {
        let of = json!({"upload": upload, "file": file, "replace": replace});
        let got = self.call(c, "files.uploadFile", of).await?;
        Ok(self.s.transfers.uploads.held(got["token"].as_str().unwrap(), Place::Here).unwrap())
    }

    async fn under(&self, c: &Conn, folder: &str, files: &[(&str, usize)], replace: bool) -> Under {
        let begun = self.begin(c, folder, files).await.unwrap();
        assert_eq!(begun["refused"], json!([]));
        let id = begun["upload"].as_u64().unwrap() as u32;
        let mut held = Vec::new();
        for n in 0..files.len() {
            held.push(self.piece_token(c, id, n, replace).await.unwrap());
        }
        Under { id, taken: begun["taken"].clone(), held }
    }

    /// Everything in the project, with the text of each file. No temporary file is among it.
    fn all(&self) -> BTreeMap<String, String> {
        let all = everything(&self.project());
        assert!(!all.keys().any(|k| k.contains(".al-")), "a temporary file is left: {all:?}");
        all
    }

    /// Until nothing is under way any more, not even an end.
    async fn settled(&self) {
        for _ in 0..500 {
            if self.s.transfers.uploads.count() == 0 && self.d.temps_left().is_empty() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("an upload is left: {:?}", self.d.temps_left());
    }
}

fn everything(root: &Path) -> BTreeMap<String, String> {
    fn walk(root: &Path, at: &Path, all: &mut BTreeMap<String, String>) {
        // Some of it may be going away just now.
        for entry in std::fs::read_dir(at).into_iter().flatten().flatten() {
            let (path, Ok(kind)) = (entry.path(), entry.file_type()) else { continue };
            let name = path.strip_prefix(root).unwrap().display().to_string();
            if kind.is_dir() {
                all.insert(format!("{name}/"), String::new());
                walk(root, &path, all);
            } else if kind.is_file() {
                all.insert(name, String::from_utf8_lossy(&std::fs::read(&path).unwrap_or_default()).into_owned());
            }
        }
    }
    let mut all = BTreeMap::new();
    walk(root, root, &mut all);
    all
}

fn path(piece: Result<UploadPiece, Why>) -> String {
    piece.unwrap().path.expect("in its place")
}

#[tokio::test]
async fn files_come_in_pieces_and_are_there_only_whole() {
    let r = rig();
    let me = r.owner();
    let before = r.all();
    let up = &r.s.transfers.uploads;
    let u = r.under(&me, "", &[("docs/deep/a.md", 6), ("b.txt", 0), ("docs/run.sh", 1)], false).await;
    assert_eq!(u.taken, json!([]));
    assert_eq!(r.all(), before, "nothing is written before a byte came");

    let half = up.piece(&u.held[0], 0, b"one").unwrap();
    assert_eq!(half, UploadPiece { received: 3, path: None });
    let shown: Vec<String> = everything(&r.project()).into_keys().filter(|k| !before.contains_key(k)).collect();
    assert!(shown.len() == 1 && own_temp(&shown[0]), "{shown:?}");
    // A piece out of its place changes nothing, and says where to go on.
    for at in [0, 2, 6] {
        assert_eq!(up.piece(&u.held[0], at, b"two"), Err(Why::At(3)));
    }
    for bytes in [&b""[..], b"four"] {
        assert_eq!(up.piece(&u.held[0], 3, bytes), Err(Why::Size));
    }
    assert_eq!(path(up.piece(&u.held[0], 3, b"two")), "docs/deep/a.md");
    assert_eq!(path(up.piece(&u.held[0], 3, b"two")), "docs/deep/a.md", "its answer was lost");
    assert_eq!(path(up.piece(&u.held[1], 0, b"")), "b.txt");
    assert_eq!(path(up.piece(&u.held[2], 0, b"x")), "docs/run.sh");
    let mode = r.project().join("b.txt").metadata().unwrap().mode() & 0o777;
    assert!(mode & 0o111 == 0 && mode & 0o600 == 0o600, "{mode:o}");

    let ended = r.call(&me, "files.endUpload", json!({"upload": u.id})).await.unwrap();
    let there = ["docs/deep/a.md", "b.txt", "docs/run.sh"];
    let there: Vec<Value> = there.iter().enumerate().map(|(n, at)| json!({"file": n, "path": at})).collect();
    assert_eq!(ended, json!({"files": there}));
    let ended = r.call(&me, "files.endUpload", json!({"upload": u.id})).await.unwrap();
    assert_eq!(ended, json!({"files": []}), "ended already");
    let all = r.all();
    for (name, text) in [("docs/deep/a.md", "onetwo"), ("b.txt", ""), ("docs/run.sh", "x")] {
        assert_eq!(all.get(name).map(String::as_str), Some(text));
    }
    assert_eq!(all.len(), before.len() + 5);
    assert!(r.d.temps_left().is_empty());
    assert_eq!(up.piece(&u.held[2], 1, b"x"), Err(Why::Ended));
}

#[tokio::test]
async fn a_token_is_its_connection_s_and_lives_as_long() {
    let r = rig();
    let (me, other) = (r.owner(), Conn::new(&r.s, crate::state::owner(), 2));
    let up = &r.s.transfers.uploads;
    let begun = r.begin(&me, "", &[("n.md", 1)]).await.unwrap();
    let of = json!({"upload": begun["upload"], "file": 0});
    assert!(r.call(&other, "files.uploadFile", of.clone()).await.is_err(), "another window's");
    let token = r.call(&me, "files.uploadFile", of).await.unwrap()["token"].as_str().unwrap().to_string();
    assert!(up.held(&token, Place::Elsewhere).is_none());
    assert!(up.held("x", Place::Here).is_none());
    r.call(&other, "files.endUpload", json!({"upload": begun["upload"]})).await.unwrap();
    assert!(up.held(&token, Place::Here).is_some(), "not ended by another window");
    r.s.transfers.disconnected(me.caller.connection);
    assert!(up.held(&token, Place::Here).is_none());
    r.settled().await;
}

#[tokio::test]
async fn a_taken_name_is_told_and_never_written_over_unasked() {
    let r = rig();
    let me = r.owner();
    let up = &r.s.transfers.uploads;
    std::fs::create_dir_all(r.project().join("sub/dir")).unwrap();
    std::fs::write(r.project().join("sub/a.md"), "theirs").unwrap();
    symlink("a.md", r.project().join("sub/link.md")).unwrap();
    let files = [("a.md", 1), ("dir", 1), ("link.md", 1), ("a.md/x", 1), ("a.md/y/z", 1), ("dir/new", 1)];
    let u = r.under(&me, "sub", &files, false).await;
    let told = |files: &[u32], path, folder, replace| json!({"files": files, "path": path, "folder": folder, "replace": replace});
    // The folder `a.md` of the upload has the name of the file too: told of once, by the first, and it is about all.
    let names =
        [told(&[0, 3, 4], "a.md", false, true), told(&[1], "dir", false, false), told(&[2], "link.md", false, false)];
    assert_eq!(u.taken, json!(names));
    let put = |n: usize| path(up.piece(&u.held[n], 0, b"m"));
    assert_eq!(put(0), "sub/a (2).md");
    assert_eq!(put(1), "sub/dir (2)");
    assert_eq!(put(2), "sub/link (2).md");
    // Both are in one folder still.
    assert_eq!((put(3), put(4)), ("sub/a.md (2)/x".into(), "sub/a.md (2)/y/z".into()));
    assert_eq!(put(5), "sub/dir/new");
    up.end(me.caller.connection, u.id, false);
    assert_eq!(r.all()["sub/a.md"], "theirs");
    let alone = r.begin(&me, "sub", &[("a.md/x", 1), ("a.md/y", 1)]).await.unwrap();
    assert_eq!(alone["taken"], json!([told(&[0, 1], "a.md", true, false)]));
}

/// A name with a sign that is not seen is another one on the disk: what is taken is told by the file's number, since the
/// window knows it by its raw name.
#[tokio::test]
async fn a_cleaned_name_that_is_taken_is_told_by_its_files() {
    let r = rig();
    let me = r.owner();
    let up = &r.s.transfers.uploads;
    let names = ["free", "a\u{200d}b.txt", "d\u{200c}/x", "d\u{200c}/y/z"];
    std::fs::write(r.project().join("a_b.txt"), "theirs").unwrap();
    std::fs::write(r.project().join("d_"), "theirs").unwrap();
    let u = r.under(&me, "", &names.map(|n| (n, 4)), true).await;
    let file = json!({"files": [1], "path": "a_b.txt", "folder": false, "replace": true});
    let folder = json!({"files": [2, 3], "path": "d_", "folder": true, "replace": false});
    assert_eq!(u.taken, json!([file, folder]));
    let put = |n: usize| path(up.piece(&u.held[n], 0, b"mine"));
    assert_eq!([put(1), put(2), put(3)], ["a_b.txt", "d_ (2)/x", "d_ (2)/y/z"]);
    up.end(me.caller.connection, u.id, false);
    let all = r.all();
    assert_eq!((all["a_b.txt"].as_str(), all["d_"].as_str()), ("mine", "theirs"));
}

/// The folders a file comes in are made or found in the project itself, never where a link leads.
#[tokio::test]
async fn a_link_on_the_way_is_not_followed() {
    let r = rig();
    let me = r.owner();
    let up = &r.s.transfers.uploads;
    let (p, elsewhere) = (r.project(), r.base.join("elsewhere"));
    std::fs::create_dir_all(p.join("docs/real")).unwrap();
    std::fs::create_dir(elsewhere.join("sub")).unwrap();
    symlink("../elsewhere", p.join("away")).unwrap();
    symlink("../../elsewhere", p.join("docs/away")).unwrap();
    symlink("docs/real", p.join("within")).unwrap();
    symlink("nowhere", p.join("dead")).unwrap();
    let before = everything(&elsewhere);
    let files = ["away/x", "away/sub/y", "away/secret", "docs/away/sub/x", "within/x", "dead/x"].map(|n| (n, 4));
    let u = r.under(&me, "", &files, true).await;
    let told = |files: &[u32], path| json!({"files": files, "path": path, "folder": true, "replace": false});
    let taken = [told(&[0, 1, 2], "away"), told(&[3], "docs/away"), told(&[4], "within"), told(&[5], "dead")];
    assert_eq!(u.taken, json!(taken), "each link has the folder's name");
    let went: Vec<String> = u.held.iter().map(|held| path(up.piece(held, 0, b"mine"))).collect();
    let want = ["away (2)/x", "away (2)/sub/y", "away (2)/secret", "docs/away (2)/sub/x", "within (2)/x", "dead (2)/x"];
    assert_eq!(went, want);
    up.end(me.caller.connection, u.id, false);
    assert_eq!(everything(&elsewhere), before);
    let all = r.all();
    assert!(want.iter().all(|at| all[*at] == "mine") && !all.contains_key("docs/real/x"), "{all:?}");
}

#[tokio::test]
async fn replace_is_for_the_very_file_the_person_was_asked_about() {
    for plain in [false, true] {
        let r = rig();
        let me = r.owner();
        let up = &r.s.transfers.uploads;
        let file = r.project().join("a.txt");
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o754)).unwrap();
        plain_disk::set(plain);
        let u = r.under(&me, "", &[("a.txt", 3), ("b.md", 3), ("a.csv", 3), ("new", 3)], true).await;
        assert_eq!(path(up.piece(&u.held[0], 0, b"new")), "a.txt");
        assert_eq!(std::fs::read(&file).unwrap(), b"new");
        assert_eq!(file.metadata().unwrap().mode() & 0o777, 0o754, "as it was");
        // An agent wrote it meanwhile, or deleted it.
        std::fs::write(r.project().join("b.md"), "agent's").unwrap();
        assert_eq!(path(up.piece(&u.held[1], 0, b"new")), "b (2).md");
        std::fs::remove_file(r.project().join("a.csv")).unwrap();
        assert_eq!(path(up.piece(&u.held[2], 0, b"new")), "a.csv");
        std::fs::write(r.project().join("new"), "agent's").unwrap();
        assert_eq!(path(up.piece(&u.held[3], 0, b"new")), "new (2)", "nobody was asked about that one");
        plain_disk::set(false);
        up.end(me.caller.connection, u.id, false);
        let all = r.all();
        assert_eq!((all["b.md"].as_str(), all["new"].as_str()), ("agent's", "agent's"));
    }
}

/// Two names for one on a disk that takes both cases for one, in one upload.
#[tokio::test]
async fn names_that_differ_in_case_alone_lose_nothing() {
    let r = rig();
    let me = r.owner();
    let up = &r.s.transfers.uploads;
    let u = r.under(&me, "", &[("Read.me", 1), ("read.ME", 1), ("Dir/a", 1), ("dir/A", 1), ("DIR", 1)], true).await;
    let paths: Vec<String> = (0u8..5).map(|n| path(up.piece(&u.held[usize::from(n)], 0, &[b'0' + n]))).collect();
    for (n, at) in paths.iter().enumerate() {
        assert_eq!(std::fs::read_to_string(r.project().join(at)).unwrap(), n.to_string(), "{paths:?}");
    }
}

#[tokio::test]
async fn hostile_names_are_refused_or_cleaned() {
    let long = "é".repeat(128);
    for bad in ["", "/etc/passwd", "../a", "a/../b", "a//b", "a/", "./a", "a\0b", ".al-0123456789abcdef.tmp", &long] {
        assert!(clean(bad, false).is_err(), "{bad:?}");
    }
    for git in [".git", ".GIT/config", "a/.Git/hooks/x", ".g\u{200c}it", "\u{feff}.git/x", "a/.gi\u{2069}t"] {
        assert_eq!(clean(git, false), Err("the .git folder is not uploaded"), "{git:?}");
    }
    assert_eq!(clean("a\nb/\u{202e}gpj.exe", false).unwrap(), ["a_b", "_gpj.exe"]);
    assert_eq!(clean(".gitignore", false).unwrap(), [".gitignore"]);
    for runs in [".envrc", ".vscode/tasks.json", "x/.CLAUDE/settings.json", ".husky/pre-commit"] {
        assert!(clean(runs, false).is_ok() && clean(runs, true).is_err(), "{runs}");
    }
    assert!(clean(&vec!["d"; 5000].join("/"), false).is_err());

    let r = rig();
    let me = r.owner();
    std::fs::create_dir_all(r.project().join(".git/hooks")).unwrap();
    for folder in [".git", ".GIT/hooks", "../elsewhere", "/etc", "a.md", "nowhere"] {
        assert!(r.begin(&me, folder, &[("x", 1)]).await.is_err(), "{folder}");
    }
    let begun = r.begin(&me, "", &[("ok", 1), (".git/config", 1)]).await.unwrap();
    assert_eq!(begun["refused"], json!([{"file": 1, "why": "the .git folder is not uploaded"}]));
    let id = begun["upload"].as_u64().unwrap() as u32;
    assert!(r.piece_token(&me, id, 1, false).await.is_err());
    assert!(r.piece_token(&me, id, 2, false).await.is_err());
    let many = vec![("x", 1); 2001];
    assert_eq!(r.begin(&me, "", &many).await.unwrap_err().reason.as_deref(), Some("tooBig"));
    let big = r.begin(&me, "", &[("x", (2 << 30) + 1)]).await.unwrap();
    assert_eq!(big["refused"][0]["why"], "a file uploads up to 2 GB");
}

#[tokio::test]
async fn an_upload_of_two_thousand_files_begins_asks_and_is_cancelled_in_the_middle() {
    let r = rig();
    let me = r.owner();
    let up = &r.s.transfers.uploads;
    let names: Vec<String> = (0..2000).map(|n| format!("big/{}/{}{n}", n % 50, "n".repeat(200))).collect();
    let files: Vec<(&str, usize)> = names.iter().map(|n| (n.as_str(), 2)).collect();
    let end = async |id: u32| r.call(&me, "files.endUpload", json!({"upload": id})).await.unwrap()["files"].clone();
    // A token for each at once, more than any window asks for.
    let u = r.under(&me, "", &files, false).await;
    assert_eq!((&u.taken, u.held.len()), (&json!([]), 2000));
    for held in &u.held[..30] {
        path(up.piece(held, 0, b"ab"));
    }
    up.piece(&u.held[30], 0, b"a").unwrap();
    assert_eq!(end(u.id).await.as_array().unwrap().len(), 30);
    r.settled().await;
    assert_eq!(r.all().values().filter(|text| *text == "ab").count(), 30);
    assert!(up.piece(&u.held[31], 0, b"ab").is_err());

    // Each name is taken now, and is told once.
    for name in &names {
        std::fs::create_dir_all(r.project().join(name).parent().unwrap()).unwrap();
        std::fs::write(r.project().join(name), "ab").unwrap();
    }
    let u = r.under(&me, "", &files, true).await;
    let taken = u.taken.as_array().unwrap();
    assert!(taken.len() == 2000 && taken.iter().enumerate().all(|(n, t)| t["files"] == json!([n])), "{}", taken.len());
    for held in &u.held[1970..] {
        path(up.piece(held, 0, b"cd"));
    }
    up.piece(&u.held[0], 0, b"c").unwrap();
    assert_eq!(end(u.id).await.as_array().unwrap().len(), 30);
    r.settled().await;
    let all = r.all();
    let with = |text: &str| all.values().filter(|t| *t == text).count();
    assert_eq!((with("cd"), with("ab")), (30, 1970));
}

const NAMES: [&str; 4] = ["a", "b", "c", "d"];

/// Something in the project before the upload: a file, a folder, or a link, inside or out.
fn entry() -> impl Strategy<Value = (Vec<usize>, usize)> {
    (prop::collection::vec(0..NAMES.len(), 1..4), 0..6usize)
}

fn named(names: &[usize]) -> String {
    names.iter().map(|n| NAMES[*n]).collect::<Vec<_>>().join("/")
}

proptest! {
    #![proptest_config(ProptestConfig { cases: 100, ..ProptestConfig::default() })]

    /// In random trees with links in and out, whatever goes up lands beneath the project, at the very path that is said,
    /// with no link in it; nothing beside the project changes, nor anything in it that nobody said Replace of.
    #[test]
    fn an_upload_stays_in_the_project(
        entries in prop::collection::vec(entry(), 0..10),
        files in prop::collection::btree_set(prop::collection::vec(0..NAMES.len(), 1..4), 1..5),
        replace in any::<bool>(),
    ) {
        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        rt.block_on(async {
            let r = rig();
            let me = r.owner();
            let (p, elsewhere) = (r.project(), r.base.join("elsewhere"));
            for dir in ["a", "b/c"] {
                std::fs::create_dir_all(elsewhere.join(dir)).unwrap();
            }
            for (names, kind) in &entries {
                let at = p.join(named(names));
                // Made only in the project itself, and where nothing is yet.
                let parent = at.parent().unwrap();
                if std::fs::create_dir_all(parent).is_err() || parent.canonicalize().unwrap() != parent {
                    continue;
                }
                let _ = match kind {
                    0 => std::fs::create_dir(&at),
                    1 => symlink(&elsewhere, &at),
                    2 => symlink(elsewhere.join("secret"), &at),
                    3 => symlink(&p, &at),
                    4 if at.symlink_metadata().is_err() => std::fs::write(&at, "theirs"),
                    _ => symlink("nowhere", &at),
                };
            }
            let (before, out) = (r.all(), everything(&elsewhere));
            let files: Vec<String> = files.iter().map(|f| named(f)).collect();
            let asked: Vec<(&str, usize)> = files.iter().map(|f| (f.as_str(), 4)).collect();
            let u = r.under(&me, "", &asked, replace).await;
            for (file, held) in files.iter().zip(&u.held) {
                let at = path(r.s.transfers.uploads.piece(held, 0, b"mine"));
                let whole = p.join(&at);
                prop_assert_eq!(whole.canonicalize().unwrap(), whole.clone(), "{} at {}", file, at);
                prop_assert_eq!(std::fs::read_to_string(&whole).unwrap(), "mine");
            }
            r.s.transfers.uploads.end(me.caller.connection, u.id, false);
            prop_assert_eq!(everything(&elsewhere), out);
            let all = r.all();
            for (name, text) in &before {
                let own = replace && files.contains(name);
                prop_assert!(all.get(name) == Some(text) || (own && all[name] == "mine"), "{} of {:?}", name, all);
            }
            Ok(())
        })?;
    }
}

proptest! {
    /// Whatever a page calls a file, it lands beneath the folder, in none of git's.
    #[test]
    fn a_clean_name_stays_beneath(path in r"[./a\\\x00\n\u{200c}\u{202e}gitGIT:é ]{0,24}") {
        if let Ok(names) = clean(&path, false) {
            let rel = RelPath::parse(&names.join("/")).unwrap();
            prop_assert_eq!(rel.names().len(), names.len());
            prop_assert!(may_go(&rel, false));
            prop_assert!(!names.iter().any(|n| n.chars().any(|c| c.is_control() || is_invisible(c))));
        }
    }
}

#[test]
fn another_name_keeps_its_ending_and_fits_the_disk() {
    assert_eq!(numbered("a.md", 2, true), "a (2).md");
    assert_eq!(numbered(".env", 2, true), ".env (2)");
    assert_eq!(numbered("site.d", 3, false), "site.d (3)");
    let long = format!("{}.md", "é".repeat(126));
    let name = numbered(&long, 12, true);
    assert!(name.len() <= NAME_BYTES && name.ends_with("é (12).md"), "{name}");
}

/// What others do at any moment of a file's way loses nothing of theirs, and nothing of the upload ends up out of the
/// project.
#[tokio::test]
async fn others_at_every_step_lose_nothing() {
    use Step::*;
    type Act = fn(&Path);
    let acts: [(&str, Act); 5] = [
        ("writes the name", |p| std::fs::write(p.join("to/n.md"), "agent's").unwrap()),
        ("replaces it", |p| {
            std::fs::write(p.join("to/new"), "agent's").unwrap();
            std::fs::rename(p.join("to/new"), p.join("to/n.md")).unwrap();
        }),
        ("a folder there", |p| {
            let _ = std::fs::remove_file(p.join("to/n.md"));
            let _ = std::fs::create_dir(p.join("to/n.md"));
        }),
        ("a link out", |p| {
            std::fs::rename(p.join("to"), p.join("was")).unwrap();
            symlink("../elsewhere", p.join("to")).unwrap();
        }),
        ("the folder goes out", |p| {
            std::fs::rename(p.join("to"), p.join("../elsewhere/to")).unwrap();
        }),
    ];
    for (what, act) in acts {
        for at in [Made, Filled, Folder, Checked, Ready, Swapped, Placed] {
            for replace in [false, true] {
                let r = rig();
                let me = r.owner();
                let p = r.project();
                std::fs::create_dir(p.join("to")).unwrap();
                if replace {
                    std::fs::write(p.join("to/n.md"), "old").unwrap();
                }
                let u = r.under(&me, "to", &[("n.md", 4)], replace).await;
                let mut acted = false;
                let done = r.s.transfers.uploads.piece_by(&u.held[0], 0, b"mine", &mut |step| {
                    if step == at && !acted {
                        acted = true;
                        act(&p);
                    }
                });
                let say = format!("{what} at {at:?}, replace {replace}: {done:?}");
                r.s.transfers.uploads.end(me.caller.connection, u.id, false);
                assert!(r.d.temps_left().is_empty(), "{say}");
                let (all, out) = (r.all(), everything(&r.base.join("elsewhere")));
                assert!(!out.keys().any(|k| k.contains(".al-")), "{say}: {out:?}");
                assert_eq!(out["secret"], "SECRET", "{say}");
                assert!(!out.values().any(|text| text == "mine"), "{say}: {out:?}");
                if acted && what != "a link out" && what != "the folder goes out" && what != "a folder there" {
                    let kept = all.values().any(|text| text == "agent's");
                    // What was in its place already is written over by them, not by the upload.
                    assert!(kept, "{say}: {all:?}");
                }
                if let Ok(piece) = &done {
                    let at = piece.path.as_deref().unwrap();
                    // Its name was given; what others did to it after is theirs.
                    assert!(at.starts_with("to/n"), "{say}");
                    if !(at == "to/n.md" && acted) {
                        assert_eq!(all[at], "mine", "{say}");
                    }
                }
            }
        }
    }
}

/// The folder is moved away the moment the file has its place, so it is taken back from there. What a program wrote into it
/// in between is on the disk nowhere else: it stays, beside the file that was replaced.
#[tokio::test]
async fn what_is_written_into_the_new_file_before_it_is_taken_back_stays() {
    for replace in [false, true] {
        let r = rig();
        let me = r.owner();
        let p = r.project();
        let away = r.base.join("elsewhere/to");
        std::fs::create_dir(p.join("to")).unwrap();
        if replace {
            std::fs::write(p.join("to/n.md"), "old").unwrap();
        }
        let u = r.under(&me, "to", &[("n.md", 4)], replace).await;
        let done = r.s.transfers.uploads.piece_by(&u.held[0], 0, b"mine", &mut |step| {
            if step == Step::Placed {
                std::fs::rename(p.join("to"), &away).unwrap();
                std::fs::write(away.join("n.md"), "written later").unwrap();
            }
        });
        assert_eq!(done, Err(Why::Moved));
        r.s.transfers.uploads.end(me.caller.connection, u.id, false);
        let out = everything(&away);
        assert!(out.values().any(|text| text == "written later"), "{replace}: {out:?}");
        assert_eq!(out.get("n.md").map(String::as_str), replace.then_some("old"), "{out:?}");
        assert!(r.d.temps_left().is_empty());
    }
}

/// Somebody replaces the file in the very moment before the two change places, and somebody writes again, in any way, while
/// the upload has the name: nothing of theirs is lost, and none of it is said to be the upload.
#[tokio::test]
async fn others_twice_around_a_replace_lose_nothing_and_are_never_the_upload() {
    type Act = fn(&Path);
    let acts: [(&str, Act, bool); 4] = [
        (
            "replaces it",
            |p| {
                std::fs::write(p.join("new"), "second").unwrap();
                std::fs::rename(p.join("new"), p.join("n.md")).unwrap();
            },
            true,
        ),
        ("writes into it", |p| std::fs::write(p.join("n.md"), "second").unwrap(), true),
        ("takes it away", |p| std::fs::rename(p.join("n.md"), p.join("away")).unwrap(), false),
        ("does nothing", |_| {}, false),
    ];
    for (what, act, writes) in acts {
        for at in [Step::Swapped, Step::Back] {
            let r = rig();
            let me = r.owner();
            let p = r.project();
            std::fs::write(p.join("n.md"), "old").unwrap();
            let u = r.under(&me, "", &[("n.md", 4)], true).await;
            let mut acted = false;
            let done = r.s.transfers.uploads.piece_by(&u.held[0], 0, b"mine", &mut |step| {
                if step == Step::Ready {
                    std::fs::write(p.join("theirs"), "first").unwrap();
                    std::fs::rename(p.join("theirs"), p.join("n.md")).unwrap();
                } else if step == at && !acted {
                    acted = true;
                    act(&p);
                }
            });
            assert!(acted);
            r.s.transfers.uploads.end(me.caller.connection, u.id, false);
            let all = r.all();
            let say = format!("{what} at {at:?}: {done:?} {all:?}");
            assert!(r.d.temps_left().is_empty(), "{say}");
            assert!(all.values().any(|text| text == "first"), "{say}");
            assert_eq!(all.values().any(|text| text == "second"), writes, "{say}");
            match &done {
                Ok(piece) => assert_eq!(all[piece.path.as_deref().unwrap()], "mine", "{say}"),
                Err(why) => assert!(*why == Why::Crossed && what != "does nothing", "{say}"),
            }
            if writes {
                assert_eq!(all["n.md"], "second", "what was written last has the name: {say}");
            }
        }
    }
}

/// The daemon ends at any moment of a Replace: the next start removes the file the person gave up, or the one that was sent,
/// and nothing else.
#[tokio::test]
async fn a_crash_around_a_replace_loses_nobody_s_file() {
    use Step::*;
    for at in [Made, Filled, Folder, Checked, Ready, Swapped, Placed] {
        for theirs in [false, true] {
            let r = rig();
            let me = r.owner();
            let p = r.project();
            std::fs::write(p.join("n.md"), "old").unwrap();
            let u = r.under(&me, "", &[("n.md", 4)], true).await;
            let ended = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                r.s.transfers.uploads.piece_by(&u.held[0], 0, b"mine", &mut |step| {
                    if step == Ready && theirs {
                        std::fs::write(p.join("theirs"), "agent's").unwrap();
                        std::fs::rename(p.join("theirs"), p.join("n.md")).unwrap();
                    }
                    if step == at {
                        std::panic::resume_unwind(Box::new("the daemon ends"));
                    }
                })
            }));
            assert!(ended.is_err());
            crate::files::save::sweep(&*r.s.transfers.fence, &*r.d, r.d.temps_left());
            assert!(r.d.temps_left().is_empty());
            let all = everything(&p);
            let temps: Vec<&String> = all.iter().filter(|(k, _)| k.contains(".al-")).map(|(_, text)| text).collect();
            let say = format!("{at:?}, theirs {theirs}: {all:?}");
            let swapped = matches!(at, Swapped | Placed);
            let agents = theirs && (swapped || at == Ready);
            assert_eq!(all.values().any(|text| text == "agent's"), agents, "{say}");
            assert_eq!(temps, if agents && at == Swapped { vec!["agent's"] } else { vec![] }, "{say}");
            let name = if at == Placed && agents { "n (2).md" } else { "n.md" };
            assert_eq!(all[name] == "mine", swapped, "{say}");
        }
    }
}

/// What comes in for a private file is as private from its first byte, and stays so under another name.
#[tokio::test]
async fn a_private_file_s_new_text_is_private_from_the_first_byte() {
    // Under a umask that gives everybody the new files; a stricter one, which is the whole process's, would hide a mistake.
    const UNDER: &str = "AGENTLOFT_TEST_UMASK_SET";
    if std::env::var_os(UNDER).is_none() {
        let me = std::env::current_exe().unwrap();
        let name = std::thread::current().name().unwrap().to_owned();
        let mut again = std::process::Command::new("/bin/sh");
        again.args(["-c", "umask 022; exec \"$0\" --exact \"$1\""]).arg(me).arg(name).env(UNDER, "1");
        let out = again.output().unwrap();
        let said = String::from_utf8_lossy(&out.stdout);
        assert!(out.status.success() && said.contains("1 passed"), "{said}{}", String::from_utf8_lossy(&out.stderr));
        return;
    }
    let mode = |at: PathBuf| at.metadata().unwrap().mode() & 0o777;
    for changed in [false, true] {
        let r = rig();
        let me = r.owner();
        let up = &r.s.transfers.uploads;
        let p = r.project();
        std::fs::write(p.join("key"), "old").unwrap();
        std::fs::set_permissions(p.join("key"), std::fs::Permissions::from_mode(0o600)).unwrap();
        let u = r.under(&me, "", &[("key", 4)], true).await;
        up.piece(&u.held[0], 0, b"mi").unwrap();
        let temp = everything(&p).into_keys().find(|k| own_temp(k)).unwrap();
        assert_eq!(mode(p.join(temp)), 0o600);
        if changed {
            std::fs::write(p.join("key"), "agent's").unwrap();
        }
        let at = path(up.piece(&u.held[0], 2, b"ne"));
        assert_eq!(at, if changed { "key (2)" } else { "key" });
        assert_eq!(mode(p.join(at)), 0o600);
    }
}

/// A group that cannot be kept gets no more than everybody has.
#[test]
fn the_new_file_is_no_more_open_than_the_one_it_replaces() {
    let tmp = tempfile::tempdir().unwrap();
    let file = File::create(tmp.path().join("f")).unwrap();
    let st = fstat(file.as_fd()).unwrap();
    let was = |mode, group| Was { seen: Seen::of(&st), mode, group };
    // No group of this user's, who is not the system's administrator.
    let another = 0x7fff_fff0;
    for (mode, kept, else_) in
        [(0o640, 0o640, 0o600), (0o664, 0o664, 0o644), (0o4755, 0o755, 0o755), (0o600, 0o600, 0o600)]
    {
        let now = || file.metadata().unwrap().mode() & 0o7777;
        like(&file, &was(mode, st.st_gid)).unwrap();
        assert_eq!(now(), kept, "{mode:o}");
        // SAFETY: no arguments, and no failure.
        if unsafe { libc::geteuid() } != 0 {
            like(&file, &was(mode, another)).unwrap();
            assert_eq!(now(), else_, "{mode:o}");
        }
    }
}

/// The person cancels, or the window goes away, at any moment: the file is there whole, or nothing is.
#[tokio::test]
async fn an_end_at_every_step_leaves_all_or_nothing() {
    use Step::*;
    for at in [Made, Filled, Folder, Checked, Placed] {
        for gone in [false, true] {
            let r = rig();
            let me = r.owner();
            let before = r.all();
            let u = r.under(&me, "", &[("x/y/n.md", 8)], false).await;
            let up = &r.s.transfers.uploads;
            assert_eq!(up.piece(&u.held[0], 0, b"half").unwrap().received, 4);
            let ends = move |s: Arc<crate::state::State>, me: ConnectionId, id: u32| match gone {
                true => {
                    s.transfers.disconnected(me);
                    None
                }
                false => Some(s.transfers.uploads.end(me, id, false)),
            };
            let mut other = None;
            let done = up.piece_by(&u.held[0], 4, b"more", &mut |step| {
                if step == at {
                    let (s, me, id) = (r.s.clone(), me.caller.connection, u.id);
                    let rt = tokio::runtime::Handle::current();
                    other = Some(std::thread::spawn(move || {
                        let _in = rt.enter();
                        ends(s, me, id)
                    }));
                    std::thread::sleep(Duration::from_millis(20));
                }
            });
            if let Some(there) = other.unwrap().join().unwrap() {
                // The window that ended it has no other word of a file whose last piece was on its way.
                let want = done.iter().map(|_| PlacedFile { file: 0, path: "x/y/n.md".into() }).collect::<Vec<_>>();
                assert_eq!(there, want, "{at:?} {done:?}");
            }
            r.settled().await;
            let mut want = before.clone();
            if done.is_ok() {
                for (k, v) in [("x/", ""), ("x/y/", ""), ("x/y/n.md", "halfmore")] {
                    want.insert(k.into(), v.into());
                }
            }
            // The folders go last.
            for _ in 0..200 {
                if everything(&r.project()) != want {
                    tokio::time::sleep(Duration::from_millis(5)).await;
                }
            }
            assert_eq!(r.all(), want, "{at:?} {gone} {done:?}");
            assert!(at != Checked && at != Placed || done.is_ok(), "{at:?} {done:?}");
        }
    }
}

#[tokio::test]
async fn a_disk_nearly_full_takes_nothing_and_keeps_nothing() {
    let r = rig();
    let me = r.owner();
    let before = r.all();
    let up = &r.s.transfers.uploads;
    up.set_room(KEEP_FREE + 7);
    let why = r.begin(&me, "", &[("a", 4), ("b", 4)]).await.unwrap_err();
    assert_eq!(why.reason.as_deref(), Some("noSpace"));
    up.set_room(KEEP_FREE + 8);
    let u = r.under(&me, "", &[("a", 4), ("b", 4)], false).await;
    assert_eq!(up.piece(&u.held[0], 0, b"aa").unwrap().received, 2);
    // Somebody else filled it meanwhile.
    up.set_room(KEEP_FREE + 1);
    assert_eq!(up.piece(&u.held[0], 2, b"aa"), Err(Why::NoSpace));
    assert_eq!(up.piece(&u.held[1], 0, b"bbbb"), Err(Why::NoSpace));
    assert_eq!(r.all(), before);
    assert_eq!(up.piece(&u.held[0], 2, b"aa"), Err(Why::Ended), "that file is over");
    up.set_room(KEEP_FREE + 100);
    let u = r.under(&me, "", &[("a", 4)], false).await;
    assert_eq!(path(up.piece(&u.held[0], 0, b"aaaa")), "a", "and the next one goes on");
}

#[tokio::test(start_paused = true)]
async fn an_upload_ends_a_minute_after_its_last_piece() {
    let r = rig();
    let me = r.owner();
    let before = r.all();
    let up = &r.s.transfers.uploads;
    let u = r.under(&me, "", &[("d/a", 9), ("d/b", 1)], false).await;
    for at in 0..3 {
        assert_eq!(up.piece(&u.held[0], at, b"x").unwrap().received, at as u32 + 1);
        tokio::time::sleep(IDLE - Duration::from_millis(10)).await;
    }
    assert_eq!(up.count(), 1);
    tokio::time::sleep(Duration::from_secs(1)).await;
    for _ in 0..500 {
        if up.count() == 0 && r.d.temps_left().is_empty() {
            break;
        }
        std::thread::sleep(Duration::from_millis(2));
        tokio::task::yield_now().await;
    }
    assert_eq!(up.piece(&u.held[0], 3, b"x"), Err(Why::Ended));
    assert_eq!(r.all(), before);
    // The person may think longer about a taken name.
    r.begin(&me, "", &[("a.md", 1)]).await.unwrap();
    tokio::time::sleep(IDLE * 10).await;
    assert_eq!(up.count(), 1);
}

/// A slow line: a piece that comes for longer than the minute, or is cut off at its end, ends nothing.
#[tokio::test(start_paused = true)]
async fn an_upload_waits_for_a_piece_that_comes_slowly() {
    let r = rig();
    let me = r.owner();
    let up = &r.s.transfers.uploads;
    let begun = r.begin(&me, "", &[("a", 2)]).await.unwrap();
    // The person thinks for longer than the minute, which begins only with the first token.
    tokio::time::sleep(IDLE * 3).await;
    let of = json!({"upload": begun["upload"], "file": 0});
    let token = r.call(&me, "files.uploadFile", of).await.unwrap()["token"].as_str().unwrap().to_string();
    let nearly = IDLE - Duration::from_millis(10);
    for _ in 0..3 {
        tokio::time::sleep(nearly).await;
        let (held, arriving) = up.coming(&token, Place::Here).expect("it is good for another try");
        assert_eq!(held.of.1, 0);
        tokio::time::sleep(IDLE * 2).await;
        assert_eq!(up.count(), 1);
        drop(arriving);
    }
    tokio::time::sleep(nearly).await;
    let (held, arriving) = up.coming(&token, Place::Here).unwrap();
    assert_eq!(path(up.piece(&held, 0, b"xx")), "a");
    drop(arriving);
    tokio::time::sleep(IDLE * 2).await;
    for _ in 0..500 {
        if up.count() == 0 {
            break;
        }
        std::thread::sleep(Duration::from_millis(2));
        tokio::task::yield_now().await;
    }
    assert!(up.count() == 0 && up.coming(&token, Place::Here).is_none(), "nothing comes any more");
}

#[tokio::test]
async fn what_the_person_takes_back_ends_it() {
    let r = rig();
    let me = r.owner();
    let up = &r.s.transfers.uploads;
    let u = r.under(&me, "", &[("d/a", 9)], false).await;
    up.piece(&u.held[0], 0, b"x").unwrap();
    up.taken_back(&ProjectId("another".into()));
    assert_eq!(up.count(), 1);
    r.call(&me, "project.remove", json!({"project": r.p.0})).await.unwrap();
    assert_eq!(up.piece(&u.held[0], 1, b"x"), Err(Why::Ended));
    r.settled().await;
    assert!(!r.project().join("d").exists());
    r.all();
}

/// What a crash leaves is taken away at the next start, by its record.
#[tokio::test]
async fn a_crash_leaves_nothing_after_the_next_start() {
    let r = rig();
    let me = r.owner();
    let before = r.all();
    let u = r.under(&me, "", &[("a", 9)], false).await;
    r.s.transfers.uploads.piece(&u.held[0], 0, b"x").unwrap();
    let theirs = r.project().join(".al-0000000000000000.tmp");
    std::fs::write(&theirs, "nobody recorded it").unwrap();
    assert_eq!(everything(&r.project()).len(), before.len() + 2);
    crate::files::save::sweep(&*r.s.transfers.fence, &*r.d, r.d.temps_left());
    assert!(theirs.exists());
    std::fs::remove_file(&theirs).unwrap();
    assert_eq!(r.all(), before);
}

#[tokio::test]
async fn a_connection_has_so_many_and_no_more() {
    let r = rig();
    let (me, other) = (r.owner(), Conn::new(&r.s, crate::state::owner(), 2));
    for _ in 0..PER_CONNECTION {
        r.begin(&me, "", &[("a", 1)]).await.unwrap();
    }
    assert_eq!(r.begin(&me, "", &[("a", 1)]).await.unwrap_err().code, ErrorCode::Limited);
    assert!(r.begin(&other, "", &[("a", 1)]).await.is_ok());
}

/// Something takes the name `images`, or its place, after the look at it: the picture goes there all the same, or nowhere.
#[tokio::test]
async fn a_picture_never_goes_into_a_folder_with_another_name() {
    let r = rig();
    let me = r.owner();
    let up = &r.s.transfers.uploads;
    let file = r.kept(&me, "a.md").await;
    let (p, png) = (r.project(), b"\x89PNG\r\n\x1a\n and the rest");
    let state = Arc::downgrade(&r.s);
    let of = Adding { file, root: p.clone(), name: "a.png".into(), size: png.len() as u32, foreign: true, state };
    let tokens = Tokens::default();
    let token = tokens.mint(me.caller.connection, &me.caller.outbox, of, Instant::now()).unwrap();
    let held = tokens.take(&token, Place::Here, Instant::now()).unwrap();
    std::fs::create_dir(p.join("pics")).unwrap();
    let images = p.join("images");
    let before = r.all();
    type Act<'a> = &'a dyn Fn(&Path);
    let turns: [(&str, bool, Act<'_>, Result<&str, &str>); 4] = [
        ("a folder", false, &|at| std::fs::create_dir(at).unwrap(), Ok("images/a.png")),
        ("a link", false, &|at| symlink("pics", at).unwrap(), Ok("pics/a.png")),
        ("a file", false, &|at| std::fs::write(at, "").unwrap(), Err("notDir")),
        ("nothing", true, &|at| std::fs::remove_dir_all(at).unwrap(), Ok("images/a.png")),
    ];
    for (what, there, act, to) in turns {
        if there {
            std::fs::create_dir(&images).unwrap();
        }
        let mut acted = false;
        let done = up.add_picture_by(&held, Arc::new(|| true), png, &mut |step| {
            if step == Step::Filled && !acted {
                acted = true;
                act(&images);
            }
        });
        assert!(!p.join("images (2)").exists(), "{what}");
        match to {
            Ok(at) => {
                assert_eq!(done.unwrap().path, "images/a.png", "{what}");
                std::fs::remove_file(p.join(at)).unwrap();
            }
            Err(why) => assert_eq!(done.unwrap_err().reason.as_deref(), Some(why), "{what}"),
        }
        let _ = std::fs::remove_file(&images);
        let _ = std::fs::remove_dir(&images);
        assert_eq!(r.all(), before, "{what}");
        assert!(r.d.temps_left().is_empty());
    }
    // A link that is turned: where it leads now.
    std::fs::create_dir(p.join("other")).unwrap();
    symlink("pics", &images).unwrap();
    let before = r.all();
    let done = up.add_picture_by(&held, Arc::new(|| true), png, &mut |step| {
        if step == Step::Filled && std::fs::read_link(&images).unwrap() == Path::new("pics") {
            std::fs::remove_file(&images).unwrap();
            symlink("other", &images).unwrap();
        }
    });
    assert_eq!(done.unwrap().path, "images/a.png");
    std::fs::remove_file(p.join("other/a.png")).expect("in the folder that the file's link names");
    std::fs::remove_file(&images).unwrap();
    symlink("pics", &images).unwrap();
    assert_eq!(r.all(), before);
}
