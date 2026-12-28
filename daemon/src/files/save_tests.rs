use std::collections::BTreeMap;
use std::fs;
use std::os::unix::fs::{MetadataExt as _, PermissionsExt as _, symlink};
use std::panic::{AssertUnwindSafe, catch_unwind, resume_unwind};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use proptest::prelude::*;

use super::*;
use crate::files::look;

/// The store's records, in memory.
#[derive(Default)]
struct Records {
    rows: Mutex<BTreeMap<i64, SaveTemp>>,
    /// The disk is full: at the first record, or when the text is ready.
    full: Option<&'static str>,
}

impl Records {
    fn refuse(&self, at: &str) -> Result<(), DomainError> {
        match self.full {
            Some(when) if when == at => Err(DomainError::Store("database or disk is full".into())),
            _ => Ok(()),
        }
    }
}

impl SaveTemps for Records {
    fn add_temp(&self, t: &SaveTemp) -> Result<i64, DomainError> {
        self.refuse("add")?;
        let mut rows = self.rows.lock().unwrap();
        let id = rows.keys().last().unwrap_or(&0) + 1;
        rows.insert(id, t.clone());
        Ok(id)
    }
    fn temp_ready(&self, id: i64, known: &[String]) -> Result<(), DomainError> {
        self.refuse("ready")?;
        self.rows.lock().unwrap().get_mut(&id).unwrap().known = Some(known.to_vec());
        Ok(())
    }
    fn temp_done(&self, id: i64) {
        self.rows.lock().unwrap().remove(&id);
    }
    fn temps_left(&self) -> Vec<(i64, SaveTemp)> {
        self.rows.lock().unwrap().iter().map(|(id, t)| (*id, t.clone())).collect()
    }
}

struct World {
    _tmp: tempfile::TempDir,
    project: PathBuf,
    outside: PathBuf,
    fence: Arc<dyn Fence>,
    temps: Records,
}

const PATH: &str = "src/a.md";

/// What is at a name.
#[derive(Debug, Clone, PartialEq, Eq)]
enum At {
    Nothing,
    Link(PathBuf),
    File(Vec<u8>, u32),
}

fn at(path: &Path) -> At {
    match fs::symlink_metadata(path) {
        Err(_) => At::Nothing,
        Ok(m) if m.is_symlink() => At::Link(fs::read_link(path).unwrap()),
        Ok(m) => At::File(fs::read(path).unwrap(), m.mode() & 0o777),
    }
}

fn names(dir: &Path) -> Vec<String> {
    let mut names: Vec<_> = fs::read_dir(dir).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect();
    names.sort();
    names
}

impl World {
    /// A project with `src/a.md`, and a folder outside it with a file of the same name.
    fn new(text: impl AsRef<[u8]>) -> World {
        let tmp = tempfile::Builder::new().prefix("save").tempdir().unwrap();
        let base = tmp.path().canonicalize().unwrap();
        for dir in ["project/src", "outside", "data"] {
            fs::create_dir_all(base.join(dir)).unwrap();
        }
        fs::write(base.join("outside/a.md"), "SECRET").unwrap();
        let (project, outside) = (base.join("project"), base.join("outside"));
        fs::write(project.join(PATH), text).unwrap();
        // Whatever the umask of who runs the tests.
        fs::set_permissions(project.join(PATH), fs::Permissions::from_mode(0o644)).unwrap();
        let fence = crate::plugins::fence::port(base.join("data"));
        World { _tmp: tmp, project, outside, fence, temps: Records::default() }
    }
    fn root(&self) -> Root {
        crate::files::root(&*self.fence, &self.project).unwrap()
    }
    fn file(&self) -> PathBuf {
        self.project.join(PATH)
    }
    fn revision(&self, path: &str) -> String {
        look(&self.root(), path, None, false).unwrap().revision()
    }
    fn save_as(&self, path: &str, base: Option<&str>, text: &str, foreign: bool) -> Result<Saved, Refused> {
        let root = self.root();
        save(&self.temps, &Save { root: &root, path, base, text, mode: None, foreign })
    }
    /// Saves over what is there now.
    fn save(&self, path: &str, text: &str) -> Result<Saved, Refused> {
        self.save_as(path, Some(&self.revision(path)), text, false)
    }
    fn stepped(&self, base: Option<&str>, text: &str, step: &mut dyn FnMut(Step)) -> Result<Saved, Refused> {
        let root = self.root();
        save_by(&self.temps, &Save { root: &root, path: PATH, base, text, mode: None, foreign: false }, step)
    }
    /// Nothing of a save is left: no temporary file, no record, and nothing outside the project was touched.
    fn is_clean(&self) {
        assert!(self.temps.rows.lock().unwrap().is_empty(), "{:?}", self.temps.rows);
        for dir in [self.project.join("src"), self.project.clone(), self.outside.clone()] {
            let left: Vec<_> = names(&dir).into_iter().filter(|n| n.starts_with(".al-")).collect();
            assert!(left.is_empty(), "{left:?} in {}", dir.display());
        }
        assert_eq!(fs::read_to_string(self.outside.join("a.md")).unwrap(), "SECRET");
    }
    /// [`World::is_clean`], but for the text a save says it kept, which is there.
    fn is_clean_but_for(&self, done: &Result<Saved, Refused>) {
        let Err(Refused::Kept(name)) = done else { return self.is_clean() };
        let src = self.project.join("src");
        let left: Vec<_> = names(&src).into_iter().filter(|n| n.starts_with(".al-")).collect();
        assert_eq!(left, [name.as_str()]);
        // Away for the look at the rest.
        fs::rename(src.join(name), src.join("kept")).unwrap();
        self.is_clean();
        fs::rename(src.join("kept"), src.join(name)).unwrap();
    }
    /// What is under every name in the file's folder.
    fn all(&self) -> Vec<At> {
        let src = self.project.join("src");
        names(&src).into_iter().map(|n| at(&src.join(n))).collect()
    }
    fn sweep(&self) {
        sweep(&*self.fence, &self.temps, self.temps.temps_left());
    }
}

// ---- others write meanwhile, or the daemon ends -------------------------------------------------------------------

/// What somebody else does to the file.
#[derive(Debug, Clone)]
enum Act {
    /// Into the file that is there, as an editor without a temporary file does.
    Write(&'static str),
    Append(&'static str),
    /// A new file over it, as an agent does.
    Replace(&'static str),
    Delete,
    /// To another name beside it.
    Move,
    Mode(u32),
    /// A link out of the project in its place.
    LinkOut,
}

impl Act {
    fn run(&self, file: &Path) {
        // A link out is replaced, never written through: that would be the test's own write outside.
        let linked = matches!(at(file), At::Link(_));
        match self {
            Act::Write(text) if !linked => fs::write(file, text).unwrap(),
            Act::Append(text) if !linked => {
                let mut to = fs::OpenOptions::new().append(true).create(true).open(file).unwrap();
                to.write_all(text.as_bytes()).unwrap();
            }
            Act::Write(text) | Act::Append(text) | Act::Replace(text) => {
                let beside = file.with_file_name("theirs");
                fs::write(&beside, text).unwrap();
                fs::rename(beside, file).unwrap();
            }
            Act::Delete => drop(fs::remove_file(file)),
            Act::Move => {
                let free = (0..).map(|n| file.with_file_name(format!("moved-{n}"))).find(|p| at(p) == At::Nothing);
                let _ = fs::rename(file, free.unwrap());
            }
            Act::Mode(mode) if !linked && file.exists() => {
                fs::set_permissions(file, fs::Permissions::from_mode(*mode)).unwrap();
            }
            Act::Mode(_) => {}
            Act::LinkOut => {
                let _ = fs::remove_file(file);
                symlink("../../outside/a.md", file).unwrap();
            }
        }
    }
}

/// As long as each other, so only a look at the bytes tells some of them apart.
const OLD: &str = "the old text\n";
const NEW: &str = "the new text\n";
const THEIRS: &str = "their words!\n";

const STEPS: [Step; 9] = [
    Step::Found,
    Step::Recorded,
    Step::Half,
    Step::Filled,
    Step::Ready,
    Step::Checked,
    Step::Swapped,
    Step::Back,
    Step::Settled,
];

fn acts() -> impl Strategy<Value = Vec<(usize, Act)>> {
    let act = prop_oneof![
        Just(Act::Write(THEIRS)),
        Just(Act::Write(OLD)),
        Just(Act::Write(NEW)),
        Just(Act::Write("")),
        Just(Act::Append("more\n")),
        Just(Act::Replace(THEIRS)),
        Just(Act::Replace(OLD)),
        Just(Act::Delete),
        Just(Act::Move),
        Just(Act::Mode(0o600)),
        Just(Act::LinkOut),
    ];
    prop::collection::vec((0..STEPS.len(), act), 0..4)
}

impl At {
    /// Whether it is what `other` is, but for the mode.
    fn alike(&self, other: &At) -> bool {
        matches!((self, other), (At::File(a, _), At::File(b, _)) if a == b) || self == other
    }
}

/// The acts of others at the steps they are for, and what they left at the name, the last of them.
struct Others<'a> {
    file: &'a Path,
    acts: Vec<(usize, Act)>,
    /// What the last one before the exchange, and the last of all, left.
    before: Option<At>,
    last: Option<At>,
    /// What one of them left and none of them has written over or deleted since, as they saw it.
    stay: Vec<At>,
}

impl Others<'_> {
    fn new(file: &Path, acts: Vec<(usize, Act)>) -> Others<'_> {
        Others { file, acts, before: None, last: None, stay: Vec::new() }
    }

    fn at(&mut self, step: Step) {
        let now = STEPS.iter().position(|s| *s == step).unwrap();
        let (due, rest) = std::mem::take(&mut self.acts).into_iter().partition(|(at, _)| *at == now);
        self.acts = rest;
        for (_, act) in due {
            let was = at(self.file);
            act.run(self.file);
            // Nothing done (a deleted file deleted again) is nobody's text.
            if at(self.file) != was || !matches!(act, Act::Delete | Act::Move | Act::Mode(_)) {
                if !matches!(act, Act::Move) {
                    // What was at the name went by this act, or on into what it left.
                    self.stay.retain(|a| !a.alike(&was));
                    self.stay.extend(Some(at(self.file)).filter(|a| *a != At::Nothing));
                }
                self.last = Some(at(self.file));
                if now < STEPS.iter().position(|s| *s == Step::Swapped).unwrap() {
                    self.before = self.last.clone();
                }
            }
        }
    }
}

proptest! {
    #![proptest_config(ProptestConfig { cases: 400, ..ProptestConfig::default() })]

    /// Whatever others do between any two steps of a save, their last word stays: the save is refused when they came
    /// before the exchange, and what they write after it goes over the saved text. Each text they did not write over
    /// themselves is somewhere, and one that is not in a file of theirs is named. Nothing else is left anywhere.
    #[test]
    fn nobody_s_write_is_lost(acts in acts(), plain in any::<bool>()) {
        let w = World::new(OLD);
        let file = w.file();
        let base = w.revision(PATH);
        let old = at(&file);
        let mut others = Others::new(&file, acts);
        plain_disk::set(plain);
        let done = w.stepped(Some(&base), NEW, &mut |step| others.at(step));
        plain_disk::set(false);
        let now = at(&file);
        match &done {
            Ok(saved) => {
                // Within one tick of a coarse clock the very same file, written again, cannot be told from the old one.
                prop_assert!(others.before.is_none() || others.before.as_ref() == Some(&old), "{:?}", others.before);
                let after = others.last.as_ref().filter(|_| others.last != others.before);
                others.stay.retain(|a| !a.alike(&old) || after == Some(a));
                let ours = At::File(NEW.into(), 0o644);
                prop_assert_eq!(&now, after.unwrap_or(&ours));
                if now == ours && others.last.is_none() {
                    prop_assert_eq!(&w.revision(PATH), &saved.revision);
                }
            }
            Err(why) => {
                prop_assert!(matches!(why, Refused::Changed | Refused::Kept(_)), "{:?}", why);
                prop_assert!(others.before.is_some(), "refused, though nobody wrote before the exchange");
                prop_assert_eq!(Some(&now), others.last.as_ref());
            }
        }
        let all = w.all();
        for text in &others.stay {
            prop_assert!(all.iter().any(|a| a.alike(text)), "{:?} is lost, left is {:?}", text, all);
        }
        prop_assert!(!plain || !matches!(done, Err(Refused::Kept(_))), "a plain rename puts nothing back");
        w.is_clean_but_for(&done);
    }

    /// The daemon ends at any step, whatever others did until then: the name holds the old text, the new one or theirs,
    /// whole. The next start removes the temporary file, unless it is the only place where somebody's text is.
    #[test]
    fn a_crash_leaves_a_whole_file(end in 0..STEPS.len(), acts in acts(), later in any::<bool>()) {
        let w = World::new(OLD);
        let file = w.file();
        let base = w.revision(PATH);
        let old = at(&file);
        let mut others = Others::new(&file, acts);
        let ended = catch_unwind(AssertUnwindSafe(|| {
            w.stepped(Some(&base), NEW, &mut |step| {
                others.at(step);
                if step == STEPS[end] {
                    resume_unwind(Box::new("the daemon ends"));
                }
            })
        }));
        let whole = |now: &At| {
            let ours = At::File(NEW.into(), 0o644);
            [Some(&old), Some(&ours), others.last.as_ref(), others.before.as_ref()].contains(&Some(now))
        };
        prop_assert!(whole(&at(&file)), "{:?}", at(&file));
        if later {
            Act::Replace("written while it was stopped").run(&file);
        }
        let now = at(&file);
        w.sweep();
        prop_assert_eq!(at(&file), now, "the sweep changes no file");
        prop_assert!(w.temps.temps_left().is_empty());
        let left: Vec<_> = names(&w.project.join("src")).into_iter().filter(|n| n.starts_with(".al-")).collect();
        prop_assert!(left.len() <= 1);
        for name in left {
            let kept = at(&w.project.join("src").join(&name));
            prop_assert!(others.last.is_some(), "only somebody else's stays");
            if ended.is_err() {
                prop_assert!(kept != old && kept != At::File(NEW.into(), 0o644), "{:?}", kept);
            } else {
                prop_assert!(matches!(&ended, Ok(Err(Refused::Kept(said))) if *said == name), "{:?}", ended);
            }
        }
        if ended.is_err() && !later && others.before.is_some() && STEPS[end] == Step::Swapped {
            // Theirs came out in the exchange, and is found under one name or the other.
            let theirs = others.before.clone().unwrap();
            let under = names(&w.project.join("src")).into_iter().map(|n| at(&w.project.join("src").join(n)));
            // A new mode on the old text is no text of theirs: the sweep takes that file, as it says.
            let known = matches!(&theirs, At::File(text, _) if text == OLD.as_bytes() || text == NEW.as_bytes());
            prop_assert!(known || under.into_iter().any(|a| a == theirs), "{:?} is nowhere", theirs);
        }
    }
}

/// A folder moved away, with a link out of the project in its place, takes no save with it, whenever it happens.
#[test]
fn a_folder_swapped_for_a_link_gets_nothing() {
    for step in STEPS.into_iter().filter(|s| ![Step::Back, Step::Settled].contains(s)) {
        for base in [true, false] {
            let w = World::new(OLD);
            let revision = base.then(|| w.revision(PATH));
            if !base {
                fs::remove_file(w.file()).unwrap();
                // What a rename in place would have found.
                fs::remove_file(w.outside.join("a.md")).unwrap();
            }
            let moved = w.project.parent().unwrap().join("moved");
            let mut swapped = false;
            let done = w.stepped(revision.as_deref(), NEW, &mut |now| {
                if now == step && !swapped {
                    swapped = true;
                    fs::rename(w.project.join("src"), &moved).unwrap();
                    symlink("../outside", w.project.join("src")).unwrap();
                }
            });
            assert_eq!(done, Err(Refused::Changed), "{step:?}");
            assert_eq!(names(&moved), if base { vec!["a.md"] } else { vec![] }, "{step:?}");
            if base {
                assert_eq!(fs::read_to_string(moved.join("a.md")).unwrap(), OLD, "{step:?}");
                assert_eq!(names(&w.outside), ["a.md"]);
                assert_eq!(fs::read_to_string(w.outside.join("a.md")).unwrap(), "SECRET");
            } else {
                assert!(names(&w.outside).is_empty(), "{step:?}");
            }
            assert!(w.temps.temps_left().is_empty());
        }
    }
}

/// Written through a descriptor opened before the save, as `>>` in a shell that is still running does.
#[test]
fn a_write_through_an_open_file_is_seen_until_the_last_compare() {
    for step in [Step::Found, Step::Ready, Step::Checked, Step::Swapped] {
        let w = World::new(OLD);
        let base = w.revision(PATH);
        let mut held = fs::OpenOptions::new().append(true).open(w.file()).unwrap();
        let done = w.stepped(Some(&base), NEW, &mut |now| {
            if now == step {
                held.write_all(b"more\n").unwrap();
            }
        });
        assert_eq!(done, Err(Refused::Changed), "{step:?}");
        assert_eq!(fs::read_to_string(w.file()).unwrap(), format!("{OLD}more\n"), "{step:?}");
        w.is_clean();
    }
}

/// Two acts of others in one save: the first comes out of the exchange, the second falls on the refused text before that
/// goes away again. Both stay, whatever the second one is.
#[test]
fn two_writes_in_one_save_both_stay() {
    let moved = |f: &Path| fs::rename(f, f.with_file_name("moved")).unwrap();
    let append = |text: &'static str| move |f: &Path| Act::Append(text).run(f);
    type Do<'a> = &'a dyn Fn(&Path);
    let cases: [(&str, Do, Do, &[&str]); 4] = [
        ("renamed away", &|f| Act::Replace(THEIRS).run(f), &moved, &[THEIRS]),
        ("two appends", &append("x\n"), &append("y\n"), &["the old text\nx\n", "the new text\ny\n"]),
        ("a new mode", &|f| Act::Replace(THEIRS).run(f), &|f| Act::Mode(0o600).run(f), &[THEIRS]),
        ("deleted", &|f| Act::Replace(THEIRS).run(f), &|f| Act::Delete.run(f), &[THEIRS]),
    ];
    let mut lost = Vec::new();
    for (case, first, second, stay) in cases {
        for at_step in [Step::Swapped, Step::Back] {
            let w = World::new(OLD);
            let (base, file) = (w.revision(PATH), w.file());
            let mut then = Some(second);
            let done = w.stepped(Some(&base), NEW, &mut |step| match step {
                Step::Checked => first(&file),
                step if step == at_step => then.take().into_iter().for_each(|act| act(&file)),
                _ => {}
            });
            assert!(matches!(done, Err(Refused::Kept(_))), "{case}: {done:?}");
            w.is_clean_but_for(&done);
            let src = w.project.join("src");
            let there: Vec<String> = names(&src).iter().map(|n| fs::read_to_string(src.join(n)).unwrap()).collect();
            let gone = stay.iter().filter(|text| !there.iter().any(|t| t == *text));
            lost.extend(gone.map(|text| format!("{case} at {at_step:?}: {text:?}, left is {there:?}")));
        }
    }
    assert!(lost.is_empty(), "{lost:#?}");
}

/// An agent that puts a new version over the file all the time: a save hears that it changed, never that it is elsewhere or
/// may not be written.
#[test]
fn a_file_replaced_while_it_is_opened_has_changed() {
    let w = World::new(OLD);
    let (base, stop) = (w.revision(PATH), std::sync::atomic::AtomicBool::new(false));
    std::thread::scope(|s| {
        s.spawn(|| {
            while !stop.load(std::sync::atomic::Ordering::Relaxed) {
                Act::Replace(THEIRS).run(&w.file());
            }
        });
        let heard: Vec<_> = (0..3000).map(|_| w.save_as(PATH, Some(&base), NEW, true)).collect();
        let looked: Vec<_> = (0..3000).filter_map(|_| look(&w.root(), PATH, None, false).err()).collect();
        stop.store(true, std::sync::atomic::Ordering::Relaxed);
        // Its first ones may still come before the first new version.
        let other: Vec<_> = heard.iter().filter(|h| !matches!(h, Ok(_) | Err(Refused::Changed))).collect();
        assert!(other.is_empty(), "{} of 3000, such as {:?}", other.len(), other[0]);
        assert!(looked.iter().all(|why| *why == Refusal::Stale), "{looked:?}");
    });
    w.is_clean();
}

#[test]
fn a_full_disk_changes_nothing() {
    for when in ["add", "ready"] {
        let mut w = World::new(OLD);
        w.temps.full = Some(when);
        assert_eq!(w.save(PATH, NEW), Err(Refused::NoSpace), "{when}");
        assert_eq!(fs::read_to_string(w.file()).unwrap(), OLD);
        w.is_clean();
    }
    assert_eq!(Refused::from(io::Error::from_raw_os_error(libc::ENOSPC)), Refused::NoSpace);
}

/// Only recorded names are ever deleted, and only files a save can have made.
#[test]
fn a_sweep_deletes_only_what_a_save_left() {
    let w = World::new(OLD);
    let src = w.project.join("src");
    let add = |name: &str, known: Option<Vec<String>>, text: &str| {
        fs::write(src.join(name), text).unwrap();
        let record = SaveTemp { root: w.project.clone(), folder: "src".into(), name: name.into(), known };
        w.temps.add_temp(&record).unwrap()
    };
    let digest = |text: &str| hex(&Sha256::digest(text));
    fs::write(src.join(".al-00000000000000ff.tmp"), "not recorded").unwrap();
    add(".al-0000000000000001.tmp", None, "half a te");
    add(".al-0000000000000002.tmp", Some(vec![digest(NEW), digest(OLD)]), OLD);
    add(".al-0000000000000003.tmp", Some(vec![digest(NEW), digest(OLD)]), THEIRS);
    add("notes.md", None, "a record that names the person's file");
    let gone = SaveTemp { root: "/nonexistent/disk".into(), ..w.temps.temps_left()[0].1.clone() };
    w.temps.add_temp(&gone).unwrap();
    w.sweep();
    assert_eq!(names(&src), [".al-0000000000000003.tmp", ".al-00000000000000ff.tmp", "a.md", "notes.md"]);
    let left = w.temps.temps_left();
    assert_eq!(left.len(), 1, "a disk that is not there now is looked at again: {left:?}");
    assert_eq!(left[0].1.root, gone.root);
}

// ---- what is refused, and what is kept ----------------------------------------------------------------------------

#[test]
fn a_save_goes_over_its_own_version_only() {
    let w = World::new(OLD);
    let first = w.revision(PATH);
    let saved = w.save_as(PATH, Some(&first), NEW, false).unwrap();
    assert_eq!(fs::read_to_string(w.file()).unwrap(), NEW);
    assert_eq!((saved.size, &saved.revision), (NEW.len() as u64, &w.revision(PATH)));
    assert_ne!(saved.revision, first);
    // The next one goes on from there; one more on the old version does not.
    assert_eq!(w.save_as(PATH, Some(&first), THEIRS, false), Err(Refused::Changed));
    let next = w.save_as(PATH, Some(&saved.revision), THEIRS, false).unwrap();
    // The very bytes count, not only the file's times.
    let mut other = next.revision.clone();
    let last = other.pop().unwrap();
    other.push(if last == '0' { '1' } else { '0' });
    assert_eq!(w.save_as(PATH, Some(&other), NEW, false), Err(Refused::Changed));
    // A file that went away is not made again unasked.
    fs::remove_file(w.file()).unwrap();
    assert_eq!(w.save_as(PATH, Some(&next.revision), NEW, false), Err(Refused::Changed));
    assert!(!w.file().exists());
    w.is_clean();
}

#[test]
fn the_same_text_writes_nothing() {
    let w = World::new("a\r\nb\r\n");
    let (before, folder) = (fs::metadata(w.file()).unwrap(), fs::metadata(w.project.join("src")).unwrap());
    let base = w.revision(PATH);
    assert_eq!(w.save(PATH, "a\nb\n").unwrap().revision, base);
    let (after, now) = (fs::metadata(w.file()).unwrap(), fs::metadata(w.project.join("src")).unwrap());
    assert_eq!((before.ino(), before.ctime_nsec()), (after.ino(), after.ctime_nsec()));
    assert_eq!(folder.mtime_nsec(), now.mtime_nsec(), "no temporary file either");
}

#[test]
fn a_file_keeps_its_line_ends_its_mark_and_its_last_line() {
    for (old, typed, new) in [
        ("a\nb\n", "a\nc\n", "a\nc\n"),
        ("a\nb", "a\nc", "a\nc"),
        ("a\nb", "a\nb\n", "a\nb\n"),
        ("a\r\nb\r\n", "a\nc\n", "a\r\nc\r\n"),
        ("a\r\nb\r\n", "a\r\nc", "a\r\nc"),
        ("a\nb\n", "a\r\nc\n", "a\nc\n"),
        ("a\r\nb\n", "a\r\nc\nd", "a\r\nc\nd"),
        ("\u{feff}a\n", "b\n", "\u{feff}b\n"),
        ("\u{feff}a\r\n", "\u{feff}b\n", "\u{feff}b\r\n"),
        ("a\n", "\u{feff}b\n", "b\n"),
        ("a\rb\n", "a\rc\n", "a\rc\n"),
        ("", "a", "a"),
        ("a", "", ""),
        ("\u{feff}", "é", "\u{feff}é"),
    ] {
        let w = World::new(old);
        let saved = w.save(PATH, typed).unwrap();
        assert_eq!(fs::read_to_string(w.file()).unwrap(), new, "{old:?} with {typed:?}");
        assert_eq!(saved.size, new.len() as u64);
        assert_eq!(saved.revision, w.revision(PATH), "{old:?}");
    }
}

proptest! {
    /// A file whose lines all end alike does so after any save, whatever ends the editor sends.
    #[test]
    fn line_ends_stay(lines in prop::collection::vec("[a-z\u{e9}]{0,4}", 1..8), crlf: bool, sent in "(\n|\r\n)", bom: bool) {
        let end = if crlf { "\r\n" } else { "\n" };
        let mark = if bom { BOM } else { "" };
        let w = World::new(format!("{mark}one{end}two{end}"));
        w.save(PATH, &lines.join(&sent)).unwrap();
        prop_assert_eq!(fs::read_to_string(w.file()).unwrap(), format!("{mark}{}", lines.join(end)));
    }
}

#[test]
fn a_file_keeps_its_mode_and_its_attributes() {
    let w = World::new(OLD);
    let name = c"user.agentloft-test";
    let file = File::open(w.file()).unwrap();
    // SAFETY: a valid descriptor, C string and value.
    let set = unsafe {
        #[cfg(target_os = "macos")]
        let r = libc::fsetxattr(file.as_raw_fd(), name.as_ptr(), b"blue".as_ptr().cast(), 4, 0, 0);
        #[cfg(target_os = "linux")]
        let r = libc::fsetxattr(file.as_raw_fd(), name.as_ptr(), b"blue".as_ptr().cast(), 4, 0);
        r
    };
    #[cfg(target_os = "macos")]
    {
        let allow = ["+a", "everyone allow read"];
        assert!(std::process::Command::new("/bin/chmod").args(allow).arg(w.file()).status().unwrap().success());
    }
    fs::set_permissions(w.file(), fs::Permissions::from_mode(0o750)).unwrap();
    w.save(PATH, NEW).unwrap();
    assert_eq!(at(&w.file()), At::File(NEW.into(), 0o750));
    // A temporary folder in memory may take no attributes (an old Linux).
    if set == 0 {
        let file = File::open(w.file()).unwrap();
        let mut value = [0u8; 8];
        // SAFETY: a valid descriptor, a C string, and a buffer of the size given.
        let n = unsafe {
            #[cfg(target_os = "macos")]
            let n = libc::fgetxattr(file.as_raw_fd(), name.as_ptr(), value.as_mut_ptr().cast(), 8, 0, 0);
            #[cfg(target_os = "linux")]
            let n = libc::fgetxattr(file.as_raw_fd(), name.as_ptr(), value.as_mut_ptr().cast(), 8);
            n
        };
        assert_eq!(&value[..usize::try_from(n).unwrap()], b"blue");
    }
    #[cfg(target_os = "macos")]
    {
        let listed = std::process::Command::new("/bin/ls").arg("-le").arg(w.file()).output().unwrap();
        assert!(String::from_utf8_lossy(&listed.stdout).contains("everyone allow read"), "the access list");
    }
}

/// The file a link leads to is written, in its own folder, and the link stays: one the pane was opened at, and one that
/// came later.
#[test]
fn a_link_stays_a_link() {
    let w = World::new(OLD);
    symlink("src/a.md", w.project.join("link")).unwrap();
    w.save("link", NEW).unwrap();
    assert_eq!(at(&w.project.join("link")), At::Link("src/a.md".into()));
    assert_eq!(fs::read_to_string(w.file()).unwrap(), NEW);
    symlink("../../outside/a.md", w.project.join("src/out")).unwrap();
    assert_eq!(w.save_as("src/out", Some("x"), NEW, false), Err(Refused::Other(Refusal::Outside)));
    assert_eq!(w.save_as("src/out", None, NEW, false), Err(Refused::Changed), "the name is taken");
    w.is_clean();
}

#[test]
fn what_cannot_be_edited_is_not_saved() {
    let w = World::new(OLD);
    let put = |name: &str, bytes: &[u8]| fs::write(w.project.join(name), bytes).unwrap();
    put("latin", b"caf\xe9\n");
    put("binary", b"\0\x01");
    put("one", b"a");
    fs::hard_link(w.project.join("one"), w.project.join("two")).unwrap();
    put("big", &vec![b'a'; EDIT_MAX as usize + 1]);
    put("locked", b"a");
    fs::set_permissions(w.project.join("locked"), fs::Permissions::from_mode(0o444)).unwrap();
    for (name, why) in [
        ("latin", FileReadOnly::NotUtf8),
        ("binary", FileReadOnly::NotText),
        ("one", FileReadOnly::HardLinks),
        ("big", FileReadOnly::TooBig),
        ("locked", FileReadOnly::NoWrite),
    ] {
        let before = fs::read(w.project.join(name)).unwrap();
        assert_eq!(w.save(name, NEW), Err(Refused::ReadOnly(why)), "{name}");
        assert_eq!(fs::read(w.project.join(name)).unwrap(), before);
    }
    let base = w.revision(PATH);
    fs::set_permissions(w.project.join("src"), fs::Permissions::from_mode(0o555)).unwrap();
    let refused = w.save(PATH, NEW);
    // And when only making the temporary file finds out.
    let made = Temp::make(
        &w.temps,
        &w.root(),
        &w.root().open_at(&RelPath::parse("src").unwrap(), DIR).unwrap(),
        b"x",
        Like::New,
        &mut |_| {},
    )
    .err();
    fs::set_permissions(w.project.join("src"), fs::Permissions::from_mode(0o755)).unwrap();
    assert_eq!(refused, Err(Refused::ReadOnly(FileReadOnly::NoWrite)));
    assert_eq!(made, Some(Refused::ReadOnly(FileReadOnly::NoWrite)));
    // As much as can be edited, and one byte more, also when the line ends make it.
    let most = "a".repeat(EDIT_MAX as usize);
    let saved = w.save_as(PATH, Some(&base), &most, false).unwrap();
    assert_eq!(saved.revision, w.revision(PATH));
    assert_eq!(w.save(PATH, &format!("{most}a")), Err(Refused::TooBig));
    put("crlf", b"a\r\n");
    assert_eq!(w.save("crlf", &"\n".repeat(EDIT_MAX as usize / 2 + 1)), Err(Refused::TooBig));
    w.is_clean();
}

/// What can make something run is changed by agentloft's own editor alone, by whatever name it is opened.
#[test]
fn a_plugin_s_view_never_changes_what_runs() {
    let w = World::new(OLD);
    fs::create_dir_all(w.project.join(".git/hooks")).unwrap();
    fs::write(w.project.join(".git/hooks/pre-commit"), OLD).unwrap();
    fs::write(w.project.join(".envrc"), OLD).unwrap();
    symlink(".git/hooks/pre-commit", w.project.join("plain")).unwrap();
    let runs = Err(Refused::ReadOnly(FileReadOnly::Runs));
    for path in [".git/hooks/pre-commit", ".envrc", "plain"] {
        let base = w.revision(path);
        assert_eq!(w.save_as(path, Some(&base), NEW, true), runs, "{path}");
        assert_eq!(look(&w.root(), path, None, true).unwrap().read_only, Some(FileReadOnly::Runs));
        assert!(look(&w.root(), path, None, false).unwrap().read_only.is_none());
        assert!(w.save_as(path, Some(&base), &format!("{NEW}{path}"), false).is_ok(), "{path}");
    }
    assert_eq!(w.save_as(".vscode", None, NEW, true), runs);
    assert!(w.save_as(PATH, Some(&w.revision(PATH)), NEW, true).is_ok());
    w.is_clean();
}

#[test]
fn a_file_that_is_gone_is_made_again_and_never_over_another() {
    let w = World::new(OLD);
    assert_eq!(w.save_as(PATH, None, NEW, false), Err(Refused::Changed));
    fs::remove_file(w.file()).unwrap();
    let saved = w.save_as(PATH, None, NEW, false).unwrap();
    assert_eq!((fs::read_to_string(w.file()).unwrap(), saved.revision), (NEW.into(), w.revision(PATH)));
    // One made in the last moment stays.
    for step in [Step::Found, Step::Recorded, Step::Ready, Step::Checked] {
        fs::remove_file(w.file()).unwrap();
        let done = w.stepped(None, NEW, &mut |now| {
            if now == step {
                fs::write(w.file(), THEIRS).unwrap();
            }
        });
        assert_eq!((done, fs::read_to_string(w.file()).unwrap()), (Err(Refused::Changed), THEIRS.into()), "{step:?}");
    }
    assert_eq!(w.save_as("gone/a.md", None, NEW, false), Err(Refused::Other(Refusal::NotFound)));
    assert_eq!(w.save_as("../outside/new", None, NEW, false), Err(Refused::Other(Refusal::BadPath)));
    symlink("../outside", w.project.join("way")).unwrap();
    assert_eq!(w.save_as("way/new", None, NEW, false), Err(Refused::Other(Refusal::Outside)));
    assert!(!w.outside.join("new").exists());
    w.is_clean();
}

/// A disk with nothing more than a plain rename takes saves and files made again all the same, and what others wrote until
/// the last compare stays.
#[test]
fn a_disk_with_a_plain_rename_takes_saves_too() {
    plain_disk::set(true);
    let w = World::new(OLD);
    assert_eq!(w.save(PATH, NEW).unwrap().revision, w.revision(PATH));
    fs::remove_file(w.file()).unwrap();
    assert_eq!(w.save_as(PATH, None, OLD, false).unwrap().revision, w.revision(PATH));
    assert_eq!(fs::read_to_string(w.file()).unwrap(), OLD);
    for base in [true, false] {
        let base = base.then(|| w.revision(PATH));
        if base.is_none() {
            fs::remove_file(w.file()).unwrap();
        }
        let done = w.stepped(base.as_deref(), NEW, &mut |step| {
            if step == Step::Checked {
                Act::Replace(THEIRS).run(&w.file());
            }
        });
        assert_eq!((done, fs::read_to_string(w.file()).unwrap()), (Err(Refused::Changed), THEIRS.into()));
    }
    w.is_clean();
    // The folder moved away in the last moment.
    let (base, moved) = (w.revision(PATH), w.project.join("moved"));
    let done = w.stepped(Some(&base), NEW, &mut |step| {
        if step == Step::Checked {
            fs::rename(w.project.join("src"), &moved).unwrap();
        }
    });
    plain_disk::set(false);
    assert_eq!((done, names(&moved)), (Err(Refused::Changed), vec!["a.md".to_string()]));
    assert_eq!(fs::read_to_string(moved.join("a.md")).unwrap(), THEIRS);
    assert!(w.temps.temps_left().is_empty());
}

/// Nobody may read a file made again who might not read the one that is gone; of one nobody knows, the umask decides, as
/// for any new file.
#[test]
fn a_file_made_again_is_as_private_as_it_was() {
    let w = World::new(OLD);
    let made = |mode| {
        fs::remove_file(w.file()).unwrap();
        let root = w.root();
        save(&w.temps, &Save { root: &root, path: PATH, base: None, text: NEW, mode, foreign: false }).unwrap();
        fs::metadata(w.file()).unwrap().mode() & 0o777
    };
    assert_eq!([0o600, 0o640, 0o755].map(|mode| made(Some(mode))), [0o600, 0o640, 0o755]);
    fs::write(w.project.join("any"), "").unwrap();
    assert_eq!(made(None), fs::metadata(w.project.join("any")).unwrap().mode() & 0o777);
    w.is_clean();
}

/// What the folder hands down to new files is not given to a file that did not have it.
#[cfg(target_os = "macos")]
#[test]
fn a_save_adds_nothing_to_an_access_list() {
    let w = World::new(OLD);
    let run = |program: &str, args: &[&str], on: &Path| {
        let done = std::process::Command::new(program).args(args).arg(on).output().unwrap();
        assert!(done.status.success(), "{done:?}");
        String::from_utf8(done.stdout).unwrap()
    };
    let list = || run("/bin/ls", &["-le"], &w.file()).lines().skip(1).map(str::to_string).collect::<Vec<_>>();
    fs::set_permissions(w.file(), fs::Permissions::from_mode(0o600)).unwrap();
    run("/bin/chmod", &["+a", "everyone allow read,file_inherit"], &w.project.join("src"));
    assert_eq!(list(), Vec::<String>::new());
    w.save(PATH, NEW).unwrap();
    assert_eq!(list(), Vec::<String>::new(), "none before, none after");
    run("/bin/chmod", &["+a", "everyone allow execute"], &w.file());
    let before = list();
    assert_eq!(before.len(), 1);
    w.save(PATH, OLD).unwrap();
    assert_eq!(list(), before);
    assert_eq!(fs::metadata(w.file()).unwrap().mode() & 0o777, 0o600);
}

/// Two saves of one version, at once: one is done, the other told.
#[test]
fn of_two_saves_of_one_version_one_is_done() {
    for _ in 0..20 {
        let w = World::new(OLD);
        let base = w.revision(PATH);
        let texts = [NEW, THEIRS];
        let done = std::thread::scope(|s| {
            let all = texts.map(|text| s.spawn(|| w.save_as(PATH, Some(&base), text, false)));
            all.map(|t| t.join().unwrap())
        });
        let won: Vec<_> = (0..2).filter(|i| done[*i].is_ok()).collect();
        assert_eq!(won.len(), 1, "{done:?}");
        assert_eq!(fs::read_to_string(w.file()).unwrap(), texts[won[0]]);
        assert!(done.contains(&Err(Refused::Changed)));
        w.is_clean();
    }
}

/// The data folder is no place for a save, even of a project around it.
#[test]
fn nothing_is_saved_in_the_data_folder() {
    let w = World::new(OLD);
    let base = w.project.parent().unwrap();
    fs::write(base.join("data/local-token"), "TOKEN").unwrap();
    let root = crate::files::root(&*w.fence, base).unwrap();
    for (path, base) in [("data/local-token", Some("x")), ("data/new", None)] {
        let what = Save { root: &root, path, base, text: NEW, mode: None, foreign: false };
        assert_eq!(save(&w.temps, &what), Err(Refused::Other(Refusal::Outside)), "{path}");
    }
    assert_eq!(names(&base.join("data")), ["local-token"]);
}
