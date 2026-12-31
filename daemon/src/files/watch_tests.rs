use std::fs;
use std::time::Instant;

use agentloft_protocol::{FileOpener, ProjectId, Target};
use serde_json::Value;

use super::*;
use crate::access::{Grant, Identity, Lookup, Resolve, Resolved};
use crate::ports::fake::RecordingFanout;
use crate::viewers::testing::{Conn, Got};

/// The panes open, by their files.
#[derive(Default)]
struct Panes(Mutex<HashMap<FileId, FileInfo>>);

impl FilePanes for Panes {
    fn file(&self, id: FileId) -> Option<FileInfo> {
        self.0.lock().unwrap().get(&id).cloned()
    }
}

impl Resolve for Panes {
    fn resolve(&self, target: &Target) -> Option<Resolved> {
        let Target::File(id) = target else { return None };
        self.file(*id).map(|f| Resolved::File { file: f.id, project: f.project })
    }
}

impl Lookup for Panes {
    fn grant(&self, _: &Identity) -> Option<Grant> {
        Some(Grant::Owner { trusted: true })
    }
}

struct Rig {
    _tmp: tempfile::TempDir,
    project: PathBuf,
    panes: Arc<Panes>,
    w: Watching,
    /// An owner's window.
    me: Conn,
}

fn rig() -> Rig {
    rig_with(cfg!(target_os = "linux"))
}

/// One that watches the folders further up, as on Linux, or not, as on a Mac.
fn rig_with(further_up: bool) -> Rig {
    let tmp = tempfile::Builder::new().prefix("watch").tempdir().unwrap();
    let base = tmp.path().canonicalize().unwrap();
    fs::create_dir_all(base.join("project/src")).unwrap();
    fs::create_dir_all(base.join("project/other")).unwrap();
    fs::create_dir_all(base.join("data")).unwrap();
    let project = base.join("project");
    for name in ["a.md", "src/a.md", "src/b.md", "other/c.md"] {
        fs::write(project.join(name), "old").unwrap();
    }
    let panes = Arc::new(Panes::default());
    let fanout = Arc::new(RecordingFanout::default());
    let me = Conn::looking(panes.clone(), crate::state::owner(), 1).join(&fanout);
    let mut w = Watching::new(crate::plugins::fence::port(base.join("data")), panes.clone(), fanout);
    Arc::get_mut(&mut w.0).unwrap().further_up = further_up;
    Rig { _tmp: tmp, project, panes, w, me }
}

impl Rig {
    /// Opens `path` in pane `id`, and reads it.
    fn open(&self, id: u32, path: &str) -> FileInfo {
        let known = self.panes.file(FileId(id));
        let file = FileInfo {
            id: FileId(id),
            project: ProjectId("p1".into()),
            path: path.into(),
            opener: FileOpener::Card,
            line: None,
            preview: false,
            opened_by: None,
            opens: 0,
            agent_opens: 0,
            typed_in: None,
            asks: None,
            generation: known.map_or(1, |f| f.generation + 1),
        };
        self.panes.0.lock().unwrap().insert(file.id, file.clone());
        self.w.sweep();
        self.read(&file);
        file
    }
    fn read(&self, file: &FileInfo) {
        self.w.read(file, &Spot::inside(&self.project, &file.path), self.mark(&file.path).as_ref());
    }
    fn mark(&self, path: &str) -> Option<Mark> {
        Some(Mark::of(&File::open(self.project.join(path)).ok()?).unwrap())
    }
    fn revision(&self, path: &str) -> Option<String> {
        self.mark(path).map(|m| m.revision)
    }
    /// The watch of every file is armed, and nothing was told meanwhile.
    async fn settled(&mut self) {
        assert_eq!(self.told(Duration::from_millis(700)).await, Vec::<(u32, Option<u32>)>::new());
    }
    /// Waits until nothing more is told: a file written in place can be seen empty first, and then its end is told as well.
    async fn quiet(&mut self) {
        let end = Instant::now() + Duration::from_secs(10);
        while !self.told(Duration::from_millis(700)).await.is_empty() {
            assert!(Instant::now() < end, "it never ends");
        }
    }
    /// The changes told in this time: the file, and the save.
    async fn told(&mut self, long: Duration) -> Vec<(u32, Option<u32>)> {
        let (end, mut told) = (Instant::now() + long, Vec::new());
        let left = || end.saturating_duration_since(Instant::now()).as_millis() as u64;
        while let Some(got) = self.me.within(left()).await {
            let Got::Event { topic, data, .. } = got else { panic!("{got:?}") };
            assert_eq!((topic.as_str(), &data["project"]), ("files.changed", &Value::from("p1")));
            let file = FileId(data["file"].as_u64().unwrap() as u32);
            assert_eq!(data["generation"], self.panes.file(file).unwrap().generation);
            told.push((file.0, data["save"].as_u64().map(|n| n as u32)));
        }
        told
    }
    /// The next change told.
    async fn next(&mut self) -> (u32, Option<u32>) {
        let end = Instant::now() + Duration::from_secs(10);
        while Instant::now() < end {
            if let Some(first) = self.told(Duration::from_millis(50)).await.first() {
                return *first;
            }
        }
        panic!("nothing was told");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_change_of_an_open_file_is_told_however_it_is_written() {
    let mut r = rig();
    let file = r.open(1, "src/a.md");
    r.settled().await;
    let at = r.project.join("src/a.md");
    // Into the file, over it, with only its mode, gone, and back.
    fs::write(&at, "in place").unwrap();
    assert_eq!(r.next().await, (1, None));
    r.quiet().await;
    fs::write(r.project.join("src/new"), "renamed over").unwrap();
    fs::rename(r.project.join("src/new"), &at).unwrap();
    assert_eq!(r.next().await, (1, None));
    r.quiet().await;
    fs::set_permissions(&at, std::os::unix::fs::PermissionsExt::from_mode(0o400)).unwrap();
    assert_eq!(r.next().await, (1, None), "it is read-only now");
    r.quiet().await;
    fs::remove_file(&at).unwrap();
    assert_eq!(r.next().await, (1, None));
    r.quiet().await;
    fs::write(&at, "again").unwrap();
    assert_eq!(r.next().await, (1, None));
    r.quiet().await;
    r.read(&file);
    // What else happens in the folder is no news of this file.
    fs::write(r.project.join("src/b.md"), "other").unwrap();
    fs::write(r.project.join("a.md"), "other").unwrap();
    r.settled().await;
}

/// The daemon was still looking at the file before, on a slow disk, when the pane went on to the next one.
#[tokio::test(flavor = "multi_thread")]
async fn a_late_read_of_the_file_before_leaves_the_next_one_followed() {
    let mut r = rig();
    let before = r.open(1, "a.md");
    let now = r.open(1, "src/b.md");
    r.settled().await;
    r.read(&before);
    r.settled().await;
    fs::write(r.project.join("src/b.md"), "new").unwrap();
    assert_eq!(r.next().await, (now.id.0, None));
    r.quiet().await;
    // Nor does it bring back one whose pane is gone.
    r.panes.0.lock().unwrap().remove(&now.id);
    r.w.sweep();
    r.read(&now);
    assert_eq!(r.w.followed(), 0);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_change_before_the_watch_is_armed_is_told() {
    let mut r = rig();
    for i in 0..5 {
        let path = ["src/a.md", "other/c.md"][i % 2];
        let mark = r.mark(path);
        // Between what the window read and the watch.
        fs::write(r.project.join(path), format!("change {i}")).unwrap();
        r.panes.0.lock().unwrap().clear();
        r.w.sweep();
        let file = r.open(1, path);
        r.panes.0.lock().unwrap().insert(file.id, FileInfo { generation: 9, ..file.clone() });
        r.w.sweep();
        r.w.read(&FileInfo { generation: 9, ..file }, &Spot::inside(&r.project, path), mark.as_ref());
        assert_eq!(r.next().await, (1, None), "{i}");
        r.told(Duration::from_millis(100)).await;
    }
}

/// With no file open nothing is watched, and one folder is watched once: the files' own, or those above as well.
#[tokio::test(flavor = "multi_thread")]
async fn only_open_files_are_watched() {
    // The project's own folder is the one above `src` and `other`.
    only_open_files(false, 2).await;
    only_open_files(true, 3).await;
}

async fn only_open_files(further_up: bool, folders: usize) {
    let mut r = rig_with(further_up);
    assert_eq!((r.w.followed(), r.w.folders()), (0, 0));
    r.open(1, "src/a.md");
    r.open(2, "src/b.md");
    r.open(3, "other/c.md");
    r.settled().await;
    assert_eq!((r.w.followed(), r.w.folders()), (3, folders));
    // The pane shows another file: the one before is followed no more.
    r.open(3, "a.md");
    r.settled().await;
    assert_eq!((r.w.followed(), r.w.folders()), (3, 2));
    fs::write(r.project.join("other/c.md"), "nobody looks").unwrap();
    r.settled().await;
    r.panes.0.lock().unwrap().clear();
    r.w.sweep();
    assert_eq!(r.w.followed(), 0);
    let end = Instant::now() + Duration::from_secs(5);
    while r.w.folders() > 0 {
        assert!(Instant::now() < end, "a folder is still watched");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    fs::write(r.project.join("src/a.md"), "nobody looks").unwrap();
    r.settled().await;
}

/// A program that writes without a break is told of at once, then twice a second, and its last write always is.
#[tokio::test(flavor = "multi_thread")]
async fn a_flood_of_writes_is_told_twice_a_second() {
    let mut r = rig();
    r.open(1, "src/a.md");
    r.settled().await;
    let at = r.project.join("src/a.md");
    let writing = tokio::task::spawn_blocking(move || {
        let end = Instant::now() + Duration::from_millis(2500);
        let mut n = 0;
        while Instant::now() < end {
            fs::write(&at, format!("write {n}")).unwrap();
            n += 1;
            std::thread::sleep(Duration::from_millis(5));
        }
        fs::write(&at, "the last").unwrap();
    });
    let told = r.told(Duration::from_millis(4500)).await;
    writing.await.unwrap();
    assert!((3..=8).contains(&told.len()), "{} in 2.5 s", told.len());
    assert!(told.iter().all(|t| *t == (1, None)));
    // Told after the last one: what the windows were told of is what is there.
    let known = r.w.0.files()[&FileId(1)].told.clone();
    assert_eq!(known, r.revision("src/a.md"));
}

/// The mode a file had is known once it is gone, also one it was given after it was read.
#[tokio::test(flavor = "multi_thread")]
async fn the_mode_of_a_file_outlives_it() {
    let mut r = rig();
    let (file, at) = (r.open(1, "src/a.md"), r.project.join("src/a.md"));
    let was = fs::metadata(&at).unwrap().permissions();
    r.settled().await;
    assert_eq!(r.w.mode(&file), Some(std::os::unix::fs::PermissionsExt::mode(&was) & 0o777));
    fs::set_permissions(&at, std::os::unix::fs::PermissionsExt::from_mode(0o600)).unwrap();
    assert_eq!(r.next().await, (1, None));
    fs::remove_file(&at).unwrap();
    r.quiet().await;
    r.read(&file);
    assert_eq!(r.w.mode(&file), Some(0o600));
    assert_eq!(r.w.mode(&FileInfo { generation: 9, ..file }), None, "of this pane's file only");
}

/// A save is told once, with its number; what somebody writes right after it is told as theirs.
#[tokio::test(flavor = "multi_thread")]
async fn a_save_is_told_apart_from_another_s_write() {
    let mut r = rig();
    let file = r.open(1, "src/a.md");
    r.settled().await;
    let at = r.project.join("src/a.md");
    let beside = r.project.join("src/.al-0000000000000000.tmp");
    let put = |text: &str| {
        fs::write(&beside, text).unwrap();
        fs::rename(&beside, &at).unwrap();
    };
    {
        let saving = r.w.saving(&file);
        put("saved");
        // The watch reports it before the save has told of itself.
        std::thread::sleep(Duration::from_millis(400));
        saving.saved(7, r.revision("src/a.md"));
    }
    assert_eq!(r.told(Duration::from_millis(1200)).await, [(1, Some(7))]);
    {
        let saving = r.w.saving(&file);
        put("saved again");
        let mark = r.revision("src/a.md");
        fs::write(&at, "and somebody wrote").unwrap();
        saving.saved(8, mark);
    }
    assert_eq!(r.told(Duration::from_millis(1200)).await, [(1, Some(8)), (1, None)]);
    {
        // The save saw itself that somebody had written.
        let saving = r.w.saving(&file);
        put("saved once more");
        saving.saved(9, None);
    }
    assert_eq!(r.told(Duration::from_millis(1200)).await, [(1, Some(9)), (1, None)]);
    {
        // Nothing was written, or the save was refused.
        r.w.saving(&file).saved(10, r.revision("src/a.md"));
        drop(r.w.saving(&file));
    }
    r.settled().await;
    // One that was refused because of a write hides it from nobody.
    let saving = r.w.saving(&file);
    put("theirs");
    std::thread::sleep(Duration::from_millis(400));
    drop(saving);
    assert_eq!(r.next().await, (1, None));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_link_s_target_and_a_folder_that_comes_back_are_followed() {
    for further_up in [false, true] {
        links_and_folders(further_up).await;
    }
}

async fn links_and_folders(further_up: bool) {
    let mut r = rig_with(further_up);
    std::os::unix::fs::symlink("../other/c.md", r.project.join("src/link")).unwrap();
    r.open(1, "src/link");
    r.settled().await;
    fs::write(r.project.join("other/c.md"), "through the target").unwrap();
    assert_eq!(r.next().await, (1, None));
    r.quiet().await;
    // The link itself leads elsewhere now, and that file is followed.
    fs::remove_file(r.project.join("src/link")).unwrap();
    std::os::unix::fs::symlink("../a.md", r.project.join("src/link")).unwrap();
    assert_eq!(r.next().await, (1, None));
    r.told(Duration::from_millis(700)).await;
    fs::write(r.project.join("a.md"), "the new target").unwrap();
    assert_eq!(r.next().await, (1, None));

    r.open(2, "src/b.md");
    r.told(Duration::from_millis(700)).await;
    fs::rename(r.project.join("src"), r.project.join("away")).unwrap();
    let told = r.told(Duration::from_millis(1500)).await;
    assert!(told.contains(&(2, None)), "{told:?}");
    fs::create_dir(r.project.join("src")).unwrap();
    fs::write(r.project.join("src/b.md"), "a new folder").unwrap();
    assert_eq!(r.next().await, (2, None));
    r.told(Duration::from_millis(700)).await;
    // And watched again.
    let start = Instant::now();
    fs::write(r.project.join("src/b.md"), "in the new folder").unwrap();
    assert_eq!(r.next().await, (2, None));
    assert!(start.elapsed() < AWAY);
}

/// A folder further up is moved away whole, as the Trash and `mv` do, and another takes its place.
#[tokio::test(flavor = "multi_thread")]
async fn a_folder_further_up_takes_its_files_along() {
    let mut r = rig();
    let at = r.project.join("docs/plans/old/later.md");
    fs::create_dir_all(at.parent().unwrap()).unwrap();
    fs::write(&at, "text").unwrap();
    r.open(1, "docs/plans/old/later.md");
    r.settled().await;
    fs::rename(r.project.join("docs/plans"), r.project.join("other/plans")).unwrap();
    assert_eq!(r.next().await, (1, None), "it is gone");
    r.quiet().await;
    // Changed where it is now, it is no news of the pane's path.
    fs::write(r.project.join("other/plans/old/later.md"), "elsewhere").unwrap();
    r.settled().await;
    fs::create_dir_all(at.parent().unwrap()).unwrap();
    fs::write(&at, "another").unwrap();
    assert_eq!(r.next().await, (1, None), "it is back");
    r.quiet().await;
    fs::write(&at, "and changed").unwrap();
    assert_eq!(r.next().await, (1, None), "the new folder is watched, not the one that went");
    r.quiet().await;
    // One puts another folder in its place in one go.
    fs::create_dir_all(r.project.join("next/old")).unwrap();
    fs::write(r.project.join("next/old/later.md"), "the next one").unwrap();
    fs::rename(r.project.join("docs/plans"), r.project.join("before")).unwrap();
    fs::rename(r.project.join("next"), r.project.join("docs/plans")).unwrap();
    assert_eq!(r.next().await, (1, None));
    r.quiet().await;
    fs::write(&at, "in the next one").unwrap();
    assert_eq!(r.next().await, (1, None));
}

/// Renamed or moved by agentloft, a file is followed under its new name, and no more under the old one.
#[tokio::test(flavor = "multi_thread")]
async fn a_file_that_moves_is_followed_where_it_went() {
    let mut r = rig();
    let file = r.open(1, "src/a.md");
    r.settled().await;
    let saving = r.w.saving(&file);
    fs::rename(r.project.join("src/a.md"), r.project.join("other/new.md")).unwrap();
    tokio::time::sleep(Duration::from_millis(300)).await;
    let moved = FileInfo { path: "other/new.md".into(), ..file };
    r.panes.0.lock().unwrap().insert(moved.id, moved.clone());
    r.w.moved(&moved, Spot::inside(&r.project, &moved.path));
    drop(saving);
    assert_eq!(r.next().await, (1, None), "its revision is another one");
    r.quiet().await;
    let above = usize::from(cfg!(target_os = "linux"));
    assert_eq!((r.w.followed(), r.w.folders()), (1, 1 + above));
    fs::write(r.project.join("src/a.md"), "somebody else's").unwrap();
    r.settled().await;
    fs::write(r.project.join("other/new.md"), "changed").unwrap();
    assert_eq!(r.next().await, (1, None));
}
