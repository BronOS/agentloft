use std::path::Path;
use std::sync::Arc;

use agentloft_protocol::{Axis, LayoutItem, Leaf, PluginId, Side, StateSnapshot, Top};

use super::*;
use crate::access::Identity;
use crate::domain::AllRunning;
use crate::domain::tests::{events, wired};
use crate::ports::{Folders as _, LayoutChange, Layouts as _, Model as _, Projects as _};

struct World {
    data: tempfile::TempDir,
    work: tempfile::TempDir,
    d: Arc<SqlDomains>,
    p: ProjectId,
}

fn open(data: &tempfile::TempDir) -> Arc<SqlDomains> {
    Arc::new(SqlDomains::open(data.path(), Arc::new(crate::ports::SystemClock)).unwrap())
}

fn world() -> World {
    let (data, work) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
    let d = open(&data);
    let p = d.add(work.path().to_path_buf()).unwrap().id;
    World { data, work, d, p }
}

fn pdf() -> FileOpener {
    FileOpener::Plugin { plugin: PluginId("acme.pdf".into()), opener: "pdf".into() }
}

impl World {
    fn ask(&self, path: &str) -> NewFile {
        NewFile {
            project: self.p.clone(),
            path: path.into(),
            opener: FileOpener::Card,
            line: None,
            place: FilePlace::Tab,
            preview: false,
            opened_by: None,
            typed: false,
            by: Opener::Shell,
            asks: None,
            beside: None,
        }
    }

    fn keep(&self, path: &str) -> FileInfo {
        self.d.open_file(self.ask(path)).unwrap()
    }

    fn look(&self, path: &str) -> FileInfo {
        self.d.open_file(NewFile { preview: true, ..self.ask(path) }).unwrap()
    }

    fn layout(&self) -> Layout {
        self.d.layout(&self.p).unwrap().1
    }

    fn rev(&self) -> u32 {
        self.d.layout(&self.p).unwrap().0
    }

    fn file(&self, id: FileId) -> FileInfo {
        self.d.file(id).unwrap()
    }

    fn restart(self) -> World {
        let World { data, work, d, p } = self;
        drop(d);
        let d = open(&data);
        World { data, work, d, p }
    }

    fn snapshot(&self) -> StateSnapshot {
        self.d.snapshot(&AllRunning, &mut || 0)
    }
}

/// A close names what the person closed: opened again since, by whomever, the pane stays, with the same page in it.
#[test]
fn a_file_opened_again_is_not_closed_by_the_close_before() {
    let w = world();
    let file = w.keep("a.rs");
    assert_eq!(file.opens, 0);
    let again = w.d.open_file(NewFile { opened_by: Some(TerminalId(5)), ..w.ask("a.rs") }).unwrap();
    assert_eq!((again.id, again.generation, again.opens), (file.id, file.generation, 1));
    let rev = w.rev();
    let late = w.d.close_file(file.id, file.generation, Some(file.opens));
    assert!(matches!(late, Err(DomainError::Invalid(_))), "{late:?}");
    assert_eq!((w.file(file.id), w.rev()), (again.clone(), rev));
    w.d.close_file(again.id, again.generation, Some(again.opens)).unwrap();
    assert!(w.d.file(file.id).is_none());
    // The close first: the open after it has a pane of its own, which that close cannot mean.
    assert_ne!(w.keep("a.rs").id, file.id);
}

/// The one preview changes in place: the same pane, in the same place of the layout, at a new generation each time.
#[test]
fn a_preview_changes_in_place() {
    let w = world();
    w.keep("kept.rs");
    let first = w.d.open_file(NewFile { preview: true, line: Some(9), ..w.ask("a.rs") }).unwrap();
    w.keep("after.rs");
    let (layout, rev) = (w.layout(), w.rev());
    let second = w.d.open_file(NewFile { preview: true, opener: pdf(), ..w.ask("b.pdf") }).unwrap();
    assert_eq!((second.id, second.path.as_str(), &second.opener), (first.id, "b.pdf", &pdf()));
    assert_eq!((second.line, second.preview, second.generation), (None, true, first.generation + 1));
    assert_eq!((w.layout(), w.rev()), (layout, rev), "no part of the layout is swapped");
    assert_eq!(w.d.files_of(&w.p).iter().filter(|f| f.preview).count(), 1);

    // What was meant for the file before is refused, and changes nothing.
    let late = w.d.keep_file(first.id, first.generation);
    assert!(matches!(late, Err(DomainError::Invalid(_))), "{late:?}");
    let late = w.d.open_with(first.id, first.generation, with(FileOpener::Card, FilePlace::Tab, Some(".rs")));
    assert!(matches!(late, Err(LayoutError::Domain(DomainError::Invalid(_)))), "{late:?}");
    assert_eq!((w.file(first.id), w.d.rules().unwrap()), (second.clone(), Rules::default()));
    for place in [FilePlace::Tab, FilePlace::Overlay] {
        let late = w.d.place_file(first.id, first.generation, place, Opener::Shell);
        assert!(matches!(late, Err(LayoutError::Domain(DomainError::Invalid(_)))), "{late:?}");
    }
    assert!(matches!(w.d.close_file(first.id, first.generation, None), Err(DomainError::Invalid(_))));
    assert_eq!((w.file(first.id), w.rev()), (second.clone(), rev));
    // Kept: its generation stays, since it shows the same, and the next look gets a pane of its own.
    let kept = w.d.keep_file(second.id, second.generation).unwrap();
    assert_eq!(kept, FileInfo { preview: false, ..second.clone() });
    let third = w.look("c.rs");
    assert_ne!(third.id, second.id);
    assert_eq!(w.file(second.id), kept);
}

fn with(opener: FileOpener, place: FilePlace, always: Option<&str>) -> OpenWith {
    OpenWith { opener, place, always: always.map(str::to_string), by: Opener::Shell }
}

/// Another opener is another generation in the same place, kept from then on; the same one is not. A choice from now on
/// is in the store with it.
#[test]
fn another_opener_shows_the_same_file() {
    let w = world();
    let look = w.look("a.rs");
    let layout = w.layout();
    let other = w.d.open_with(look.id, look.generation, with(pdf(), FilePlace::Tab, None)).unwrap();
    assert_eq!(other, FileInfo { opener: pdf(), generation: look.generation + 1, preview: false, ..look });
    assert_eq!((w.layout(), w.d.rules().unwrap()), (layout, Rules::default()));
    let same = w.d.open_with(other.id, other.generation, with(pdf(), FilePlace::Tab, Some(".RS"))).unwrap();
    assert_eq!(same, other);
    let over = w.d.open_with(other.id, other.generation, with(FileOpener::Card, FilePlace::Overlay, None)).unwrap();
    assert_eq!((over.generation, w.layout().overlays.len()), (other.generation + 1, 1));
    let back = w.d.open_with(over.id, over.generation, with(FileOpener::Card, FilePlace::Tab, None)).unwrap();
    assert_eq!((back, w.layout().overlays.len()), (over, 0));
    let w = w.restart();
    let rule = Rule { kind: ".rs".into(), opener: pdf(), place: Some(FilePlace::Tab), by: By::Person };
    assert_eq!(w.d.rules().unwrap().0, [rule]);
}

/// A side panel is a place like a tab: "in a tab" takes no file out of it.
#[test]
fn another_opener_leaves_a_file_in_its_panel() {
    let w = world();
    let file = w.keep("a.rs");
    let to = MoveTo::Dock { zone: agentloft_protocol::Zone::Right, before: None };
    w.d.change(&w.p, LayoutChange::Move { item: LayoutItem::File { file: file.id }, to }).unwrap();
    let layout = w.layout();
    w.d.open_with(file.id, file.generation, with(pdf(), FilePlace::Tab, None)).unwrap();
    assert_eq!(w.layout(), layout);
}

/// Each project has a preview of its own.
#[test]
fn a_preview_is_a_project_s() {
    let w = world();
    let other_folder = tempfile::tempdir().unwrap();
    let other = w.d.add(other_folder.path().to_path_buf()).unwrap().id;
    let here = w.look("a.rs");
    let there = w.d.open_file(NewFile { project: other.clone(), preview: true, ..w.ask("a.rs") }).unwrap();
    assert_ne!(here.id, there.id);
    assert_eq!((w.file(here.id), w.d.files_of(&other)), (here, vec![there]));
}

#[test]
fn a_file_is_open_once() {
    let w = world();
    let look = w.look("a.rs");
    let line = w.d.open_file(NewFile { preview: true, line: Some(42), opener: pdf(), ..w.ask("a.rs") }).unwrap();
    assert_eq!(line, FileInfo { line: Some(42), opens: 1, ..look.clone() }, "the same pane and opener, at the line");
    assert_eq!(w.look("a.rs").line, Some(42), "no line asked for: it stays");
    // Opened to keep, it is kept, and looking at it again does not make it a preview.
    assert!(!w.keep("a.rs").preview);
    assert!(!w.look("a.rs").preview);
    assert_eq!(w.d.files_of(&w.p).len(), 1);

    // An overlay comes to the top, and stays an overlay.
    let over = |path: &str| w.d.open_file(NewFile { place: FilePlace::Overlay, ..w.ask(path) }).unwrap().id;
    let (one, two) = (over("one.png"), over("two.png"));
    let stack = || w.layout().overlays.iter().map(|o| o.shows.leaf()).collect::<Vec<_>>();
    assert_eq!(stack(), [Leaf::File { file: one }, Leaf::File { file: two }]);
    assert_eq!(w.keep("one.png").id, one);
    assert_eq!(stack(), [Leaf::File { file: two }, Leaf::File { file: one }]);
}

/// A split or a group a person moves takes the preview with it: that file is kept too.
#[test]
fn a_moved_node_keeps_the_preview_in_it() {
    for group in [false, true] {
        let w = world();
        let other = w.keep("other.rs");
        let look = w.look("a.rs");
        let node_of = |w: &World| {
            w.layout().main.iter().find_map(|t| match t {
                Top::Split(s) => Some(s.id.clone()),
                Top::Group(g) => Some(g.id.clone()),
                _ => None,
            })
        };
        let pane = Leaf::File { file: look.id };
        let to = if group {
            MoveTo::Into { target: LayoutItem::File { file: look.id }, before: None }
        } else {
            MoveTo::Beside { pane, side: Side::Right }
        };
        w.d.change(&w.p, LayoutChange::Move { item: LayoutItem::File { file: other.id }, to }).unwrap();
        assert!(w.file(look.id).preview, "what is moved beside or into it leaves it a preview");
        let node = node_of(&w).unwrap();
        let to = MoveTo::Dock { zone: agentloft_protocol::Zone::Right, before: None };
        let dock = w.d.change(&w.p, LayoutChange::Move { item: LayoutItem::Node { node: node.clone() }, to });
        // A node goes to no panel: a refusal keeps nothing.
        assert!(dock.is_err() && w.file(look.id).preview, "{dock:?}");
        w.keep("last.rs");
        let to = MoveTo::Tab { before: None };
        w.d.change(&w.p, LayoutChange::Move { item: LayoutItem::Node { node }, to }).unwrap();
        assert_eq!(w.file(look.id), FileInfo { preview: false, ..look.clone() }, "group: {group}");
        assert_ne!(w.look("b.rs").id, look.id);
    }
}

/// An agent's file, one over the window and one a person moves are kept: the next look never takes their place.
#[test]
fn what_is_meant_to_stay_is_no_preview() {
    let w = world();
    let look = |change: &dyn Fn(NewFile) -> NewFile, path: &str| {
        w.d.open_file(change(NewFile { preview: true, ..w.ask(path) })).unwrap()
    };
    let agent = |new: NewFile| NewFile { opened_by: Some(TerminalId(3)), ..new };
    let over = |new: NewFile| NewFile { place: FilePlace::Overlay, ..new };
    let shown = look(&agent, "agent.md");
    assert_eq!((shown.preview, shown.opened_by), (false, Some(TerminalId(3))));
    assert!(!look(&over, "over.png").preview);

    let preview = w.look("a.rs");
    assert!(preview.preview);
    let again = look(&agent, "a.rs");
    assert_eq!((again.id, again.preview, again.opened_by), (preview.id, false, None), "the person opened it");

    let moved = w.look("b.rs");
    let to = MoveTo::Beside { pane: Leaf::File { file: shown.id }, side: Side::Right };
    w.d.change(&w.p, LayoutChange::Move { item: LayoutItem::File { file: moved.id }, to }).unwrap();
    assert_eq!(w.file(moved.id), FileInfo { preview: false, ..moved.clone() });
    let has_split = |t: &Top| matches!(t, Top::Split(s) if s.axis == Axis::Row && s.children.len() == 2);
    assert!(w.layout().main.iter().any(has_split));

    let placed = w.look("c.rs");
    w.d.place_file(placed.id, placed.generation, FilePlace::Overlay, Opener::Shell).unwrap();
    assert!(!w.file(placed.id).preview);
    assert_eq!(layout::place_of(&w.layout(), placed.id), Some(Place::Overlay));
    w.d.place_file(placed.id, placed.generation, FilePlace::Tab, Opener::Shell).unwrap();
    assert_eq!(layout::place_of(&w.layout(), placed.id), Some(Place::Main));
    // In a split it is in the tab row already.
    let (layout, rev) = (w.layout(), w.rev());
    w.d.place_file(moved.id, moved.generation, FilePlace::Tab, Opener::Shell).unwrap();
    assert_eq!((w.layout(), w.rev()), (layout, rev));
}

/// The person's own click brings an overlay to the front; an agent's call never puts it over the one in use.
#[test]
fn an_agent_raises_no_overlay() {
    let w = world();
    let over = |path: &str| w.d.open_file(NewFile { place: FilePlace::Overlay, ..w.ask(path) }).unwrap();
    let (under, front) = (over("under.md"), over("front.md"));
    let top = || w.layout().overlays.last().map(|o| o.shows.clone());
    let (rev, agent) = (w.rev(), Some(TerminalId(3)));
    let got = w.d.open_file(NewFile { opened_by: agent, line: Some(7), ..w.ask("under.md") }).unwrap();
    assert_eq!((got.id, got.line), (under.id, Some(7)), "at the agent's line, where it is");
    assert_eq!((top(), w.rev()), (Some(Docked::File { file: front.id }), rev));
    w.keep("under.md");
    assert_eq!(top(), Some(Docked::File { file: under.id }));
}

#[test]
fn a_project_has_at_most_32() {
    let w = world();
    let look = w.look("look.rs");
    for n in 1..MAX_FILES {
        w.keep(&format!("{n}.rs"));
    }
    let before = (w.layout(), w.d.files_of(&w.p));
    let full = w.d.open_file(w.ask("more.rs")).unwrap_err();
    assert_eq!(full, LayoutError::Refused(LayoutRefusal::Full { cap: 32 }));
    assert_eq!((w.layout(), w.d.files_of(&w.p)), before, "a refusal changes nothing");
    // One that needs no new pane still opens.
    assert_eq!(w.look("more.rs").id, look.id);
    assert_eq!(w.keep("1.rs").path, "1.rs");
    w.d.close_file(look.id, w.file(look.id).generation, None).unwrap();
    w.keep("last.rs");

    w.d.remove(&w.p).unwrap();
    assert!(w.d.files_of(&w.p).is_empty(), "a removed project's files go");
    let rows: u32 = w.d.store().read(|c| c.query_row("SELECT count(*) FROM files", [], |r| r.get(0))).unwrap();
    assert_eq!(rows, 0);
}

/// Files, overlays among them, come back as they were, and ids are never used again.
#[test]
fn files_survive_a_restart() {
    let w = world();
    let tab = w.d.open_file(NewFile { line: Some(7), opened_by: Some(TerminalId(3)), ..w.ask("src/a.rs") }).unwrap();
    let over = w.d.open_file(NewFile { place: FilePlace::Overlay, opener: pdf(), ..w.ask("/srv/pdf/b.pdf") }).unwrap();
    w.look("c.rs");
    let look = w.look("d.rs");
    let closed = w.keep("closed.rs");
    w.d.close_file(closed.id, closed.generation, None).unwrap();
    let before = w.layout();
    // One outside the project asks, unless its folder is allowed.
    w.d.allow_folder(&w.p, Path::new("/srv/pdf"), false).unwrap();
    let asks = w.d.open_file(NewFile { asks: Some("/srv/x".into()), ..w.ask("/srv/x/y") }).unwrap();
    let before_asks = w.layout();

    let w = w.restart();
    assert_eq!(w.d.file(asks.id).as_ref(), Some(&asks));
    assert_eq!(w.layout(), before_asks);
    w.d.close_file(asks.id, asks.generation, None).unwrap();
    // The count of an agent's opens is not stored.
    assert_eq!(w.d.files_of(&w.p), [FileInfo { agent_opens: 0, ..tab }, over, look.clone()]);
    assert_eq!(w.layout(), before);
    let next = w.look("e.rs");
    assert_eq!((next.id, next.generation), (look.id, look.generation + 1), "still the one preview");
    assert_ne!(w.keep("f.rs").id, closed.id, "an id is never used again");
}

/// A row and a leaf without each other, and an opener nobody can read, as a damaged store could have them.
#[test]
fn a_damaged_store_is_repaired_at_the_start() {
    let w = world();
    let (kept, no_row, no_leaf) = (w.keep("kept.rs"), w.keep("no-row.rs"), w.keep("no-leaf.rs"));
    let without = layout::remove(&w.layout(), no_leaf.id);
    w.d.store()
        .write(|tx| {
            delete(tx, &[no_row.id])?;
            layouts::save(tx, &w.p, &without)?;
            tx.execute("UPDATE files SET opener = 'not json' WHERE file = ?1", [kept.id.0])
        })
        .unwrap();
    let w = w.restart();
    assert_eq!(w.d.files_of(&w.p), [FileInfo { opener: FileOpener::Card, ..kept.clone() }]);
    assert_eq!(layout::leaves(&w.layout()), [Leaf::File { file: kept.id }]);
    let rows: u32 = w.d.store().read(|c| c.query_row("SELECT count(*) FROM files", [], |r| r.get(0))).unwrap();
    assert_eq!(rows, 1);
}

/// The store itself refuses a second preview and a file open twice.
#[test]
fn the_store_holds_one_preview_and_each_file_once() {
    let w = world();
    let (a, b) = (w.look("a.rs"), w.keep("b.rs"));
    let write = |f: &FileInfo| w.d.store().write(|tx| save(tx, f));
    assert!(write(&FileInfo { preview: true, ..b.clone() }).is_err());
    assert!(write(&FileInfo { path: a.path, ..b.clone() }).is_err());
    assert!(write(&b).is_ok());
}

#[test]
fn a_failed_commit_changes_nothing() {
    let w = world();
    let (_fanout, o) = wired(&w.d);
    let look = w.look("a.rs");
    let before = (w.snapshot(), events(&o).len());
    w.d.store().fail_commits(true);
    assert!(w.d.open_file(w.ask("b.rs")).is_err());
    assert!(w.d.open_file(NewFile { preview: true, ..w.ask("b.rs") }).is_err());
    assert!(w.d.place_file(look.id, look.generation, FilePlace::Overlay, Opener::Shell).is_err());
    assert!(w.d.keep_file(look.id, look.generation).is_err());
    assert!(w.d.close_file(look.id, look.generation, None).is_err());
    let to = MoveTo::Dock { zone: agentloft_protocol::Zone::Right, before: None };
    assert!(w.d.change(&w.p, LayoutChange::Move { item: LayoutItem::File { file: look.id }, to }).is_err());
    w.d.store().fail_commits(false);
    assert_eq!((w.snapshot(), events(&o).len()), before);
}

/// The file is told before the layout that names it; one that changes in place moves no layout.
#[test]
fn a_window_hears_of_the_file_before_its_place() {
    let w = world();
    let (_fanout, o) = wired(&w.d);
    let topics = || events(&o).into_iter().map(|(_, topic, _)| topic).collect::<Vec<_>>();
    let look = w.look("a.rs");
    assert_eq!(topics(), ["files.pane", "layout.changed"]);
    w.look("b.rs");
    assert_eq!(topics()[2..], ["files.pane"]);
    w.look("b.rs");
    assert_eq!(topics()[3..], ["files.pane"], "opened again: a close names how often");
    w.d.close_file(look.id, w.file(look.id).generation, None).unwrap();
    assert_eq!(topics()[4..], ["layout.changed", "files.closed"]);
}

/// Through the real model: a guest of every tab learns that a file is open and nothing more, and a file that changes in
/// place changes nothing it is shown.
#[test]
fn a_guest_sees_that_a_file_is_open_and_no_more() {
    use crate::access::{Grant, Scope, view_snapshot};
    let w = world();
    let guest = Grant::Guest {
        project: w.p.clone(),
        scope: Scope::All,
        plugins: Default::default(),
        views: Default::default(),
    };
    let look =
        w.d.open_file(NewFile { preview: true, opener: pdf(), line: Some(4242), ..w.ask("secret.pdf") }).unwrap();
    let over = w.d.open_file(NewFile { place: FilePlace::Overlay, ..w.ask("over.md") }).unwrap();
    let seen = view_snapshot(&guest, &w.snapshot());
    assert_eq!(seen.files.iter().map(|f| f.id).collect::<Vec<_>>(), [look.id], "not {:?}, an overlay", over.id);
    let text = serde_json::to_string(&seen).unwrap();
    for word in ["secret", "pdf", "4242", "over.md", w.work.path().to_str().unwrap()] {
        assert!(!text.contains(word), "{word} in {text}");
    }
    w.look("other.rs");
    assert_eq!(view_snapshot(&guest, &w.snapshot()), seen);
}

/// A move names a file of its own project, or it is refused before anything is read.
#[test]
fn a_layout_target_with_a_file_resolves_in_its_project_only() {
    use agentloft_protocol::Target;
    let w = world();
    let other_folder = tempfile::tempdir().unwrap();
    let other = w.d.add(other_folder.path().to_path_buf()).unwrap().id;
    let file = w.keep("a.rs").id;
    let at =
        |project: &ProjectId, file| Target::Layout { project: project.clone(), items: vec![LayoutItem::File { file }] };
    assert!(w.d.resolve(&at(&w.p, file)).is_some());
    assert!(w.d.resolve(&at(&other, file)).is_none());
    assert!(w.d.resolve(&at(&w.p, FileId(99))).is_none());
    assert!(w.d.grant(&Identity::LocalShell).is_some());
}

/// Each open by an agent counts, also of a file the person opened and at the line it already has: a window marks it new
/// by this count. The person's own opens do not.
#[test]
fn an_agent_s_opens_are_counted() {
    let w = world();
    let mine = w.look("a.rs");
    let agent = |line| w.d.open_file(NewFile { opened_by: Some(TerminalId(3)), line, ..w.ask("a.rs") }).unwrap();
    assert_eq!(mine.agent_opens, 0);
    assert_eq!(w.d.open_file(NewFile { line: Some(2), ..w.ask("a.rs") }).unwrap().agent_opens, 0);
    assert_eq!((agent(Some(5)).agent_opens, agent(Some(5)).agent_opens), (1, 2));
    assert_eq!(w.file(mine.id).opened_by, None, "the person opened it first");
    assert_eq!(w.look("a.rs").agent_opens, 2);
}

/// What the person typed in a terminal's shell names that terminal until the file is opened in another way.
#[test]
fn an_open_typed_in_a_shell_names_its_terminal() {
    let w = world();
    let typed = |path: &str, by| w.d.open_file(NewFile { opened_by: by, typed: true, ..w.ask(path) }).unwrap().typed_in;
    assert_eq!(typed("a.rs", Some(TerminalId(3))), Some(TerminalId(3)));
    assert_eq!(typed("a.rs", Some(TerminalId(4))), Some(TerminalId(4)), "open already");
    let agent = w.d.open_file(NewFile { opened_by: Some(TerminalId(4)), ..w.ask("a.rs") }).unwrap();
    assert_eq!(agent.typed_in, None);
    typed("a.rs", Some(TerminalId(3)));
    assert_eq!(w.keep("a.rs").typed_in, None);
}

/// What a save records is there after the daemon ends in the middle of it.
#[test]
fn a_save_under_way_is_known_after_a_restart() {
    use crate::ports::{SaveTemp, SaveTemps as _};
    let w = world();
    let temp = |name: &str| SaveTemp { root: "/p".into(), folder: "src".into(), name: name.into(), known: None };
    let (a, b, c) = (temp("a"), temp("b"), temp("c"));
    let ids = [&a, &b, &c].map(|t| w.d.add_temp(t).unwrap());
    w.d.temp_ready(ids[1], &["new".into(), "old".into()]).unwrap();
    w.d.temp_done(ids[2]);
    assert!(w.d.temp_ready(ids[2], &[]).is_err(), "no record, no save");
    let w = w.restart();
    let b = SaveTemp { known: Some(vec!["new".into(), "old".into()]), ..b };
    assert_eq!(w.d.temps_left(), [(ids[0], a), (ids[1], b)]);
}
