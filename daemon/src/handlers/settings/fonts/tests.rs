//! Fonts built here, byte by byte, with only the tables the scan reads: no font file is checked in, and each test
//! says exactly what its fonts are.

use std::path::Path;
use std::time::{Duration, Instant};

use std::sync::mpsc;
use std::sync::{Arc, Mutex};

use super::{Kept, Scan, answer};

/// The families a scan of `dirs` finds, after checking it looked everywhere.
fn scan(dirs: &[std::path::PathBuf], deadline: Instant) -> Vec<String> {
    let found = super::scan(dirs, deadline);
    assert!(found.complete, "the scan finished before its deadline");
    found.families
}

/// The printable ASCII characters, glyphs 1 to 95 (glyph 0 is the missing glyph).
const ASCII: std::ops::RangeInclusive<u32> = 0x20..=0x7e;

struct Spec<'a> {
    /// (name id, text): 1 is the family, 16 the typographic family.
    names: &'a [(u16, &'a str)],
    /// The characters the font maps, each to the next glyph.
    chars: std::ops::RangeInclusive<u32>,
    /// The advance width of each mapped character.
    width: fn(char) -> u16,
    /// The `post` table's fixed-pitch flag.
    fixed: bool,
}

fn mono(family: &str) -> Spec<'_> {
    Spec { names: leak(&[(1, family)]), chars: ASCII, width: |_| 600, fixed: true }
}

fn proportional(family: &str) -> Spec<'_> {
    Spec { names: leak(&[(1, family)]), chars: ASCII, width: |c| if c == 'i' { 250 } else { 600 }, fixed: false }
}

fn leak<'a>(names: &[(u16, &'a str)]) -> &'a [(u16, &'a str)] {
    Box::leak(names.to_vec().into_boxed_slice())
}

fn u16s(v: &[u16]) -> Vec<u8> {
    v.iter().flat_map(|x| x.to_be_bytes()).collect()
}

/// The tables of one face, by tag.
fn tables(spec: &Spec) -> Vec<([u8; 4], Vec<u8>)> {
    let chars: Vec<u32> = spec.chars.clone().collect();
    let glyphs = chars.len() as u16 + 1;
    let mut head = vec![0u8; 54];
    head[..4].copy_from_slice(&0x0001_0000u32.to_be_bytes());
    head[12..16].copy_from_slice(&0x5f0f_3cf5u32.to_be_bytes());
    head[18..20].copy_from_slice(&1000u16.to_be_bytes());
    let mut hhea = vec![0u8; 36];
    hhea[..4].copy_from_slice(&0x0001_0000u32.to_be_bytes());
    hhea[34..36].copy_from_slice(&glyphs.to_be_bytes());
    let mut maxp = 0x0000_5000u32.to_be_bytes().to_vec();
    maxp.extend(glyphs.to_be_bytes());
    // cmap: one Windows full-Unicode subtable, format 12, one group.
    let mut cmap = u16s(&[0, 1, 3, 10]);
    cmap.extend(12u32.to_be_bytes());
    cmap.extend(u16s(&[12, 0]));
    cmap.extend((16u32 + 12).to_be_bytes());
    cmap.extend(0u32.to_be_bytes());
    cmap.extend(1u32.to_be_bytes());
    for v in [*spec.chars.start(), *spec.chars.end(), 1] {
        cmap.extend(v.to_be_bytes());
    }
    let mut hmtx = u16s(&[500, 0]);
    for c in &chars {
        hmtx.extend(u16s(&[(spec.width)(char::from_u32(*c).unwrap()), 0]));
    }
    // name: Windows, Unicode BMP, US English.
    let strings: Vec<Vec<u8>> =
        spec.names.iter().map(|(_, t)| t.encode_utf16().flat_map(u16::to_be_bytes).collect()).collect();
    let count = spec.names.len() as u16;
    let mut name = u16s(&[0, count, 6 + 12 * count]);
    let mut at = 0u16;
    for ((id, _), s) in spec.names.iter().zip(&strings) {
        name.extend(u16s(&[3, 1, 0x0409, *id, s.len() as u16, at]));
        at += s.len() as u16;
    }
    name.extend(strings.concat());
    let mut post = vec![0u8; 32];
    post[..4].copy_from_slice(&0x0003_0000u32.to_be_bytes());
    post[12..16].copy_from_slice(&u32::from(spec.fixed).to_be_bytes());
    vec![
        (*b"cmap", cmap),
        (*b"head", head),
        (*b"hhea", hhea),
        (*b"hmtx", hmtx),
        (*b"maxp", maxp),
        (*b"name", name),
        (*b"post", post),
    ]
}

/// One face's table directory and tables, for a face that starts at `base` in its file.
fn face(spec: &Spec, base: usize) -> Vec<u8> {
    let tables = tables(spec);
    let mut out = 0x0001_0000u32.to_be_bytes().to_vec();
    out.extend(u16s(&[tables.len() as u16, 0, 0, 0]));
    let mut at = base + 12 + 16 * tables.len();
    let mut data = Vec::new();
    for (tag, t) in &tables {
        out.extend(tag);
        out.extend(0u32.to_be_bytes());
        out.extend((at as u32).to_be_bytes());
        out.extend((t.len() as u32).to_be_bytes());
        let padded = t.len().div_ceil(4) * 4;
        data.extend(t);
        data.resize(data.len() + padded - t.len(), 0);
        at += padded;
    }
    out.extend(data);
    out
}

/// A font collection: its faces one after the other.
fn collection(specs: &[Spec]) -> Vec<u8> {
    let mut out = b"ttcf".to_vec();
    out.extend(0x0001_0000u32.to_be_bytes());
    out.extend((specs.len() as u32).to_be_bytes());
    let mut base = 12 + 4 * specs.len();
    let mut faces = Vec::new();
    for s in specs {
        out.extend((base as u32).to_be_bytes());
        let f = face(s, base);
        base += f.len();
        faces.extend(f);
    }
    out.extend(faces);
    out
}

fn put(dir: &Path, file: &str, bytes: Vec<u8>) {
    let path = dir.join(file);
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, bytes).unwrap();
}

fn soon() -> Instant {
    Instant::now() + Duration::from_secs(10)
}

#[test]
fn only_fixed_pitch_fonts_are_listed() {
    let dir = tempfile::tempdir().unwrap();
    put(dir.path(), "Fixture Mono.ttf", face(&mono("Fixture Mono"), 0));
    put(dir.path(), "Fixture Sans.ttf", face(&proportional("Fixture Sans"), 0));
    assert_eq!(scan(&[dir.path().into()], soon()), ["Fixture Mono"]);
}

#[test]
fn the_scan_finds_fonts_below_its_folders_and_lists_a_family_once() {
    let (a, b) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
    put(a.path(), "Mono Regular.ttf", face(&mono("Fixture Mono"), 0));
    put(a.path(), "Supplemental/Mono Bold.OTF", face(&mono("Fixture Mono"), 0));
    put(b.path(), "deep/er/Code.ttf", face(&mono("Another Code"), 0));
    put(b.path(), "Code.woff2", face(&mono("Not A Font File"), 0));
    let missing = a.path().join("no such folder");
    assert_eq!(scan(&[a.path().into(), missing, b.path().into()], soon()), ["Another Code", "Fixture Mono"]);
}

#[test]
fn a_collection_lists_its_monospace_faces() {
    let dir = tempfile::tempdir().unwrap();
    put(dir.path(), "Both.ttc", collection(&[proportional("Fixture Sans"), mono("Fixture Mono")]));
    assert_eq!(scan(&[dir.path().into()], soon()), ["Fixture Mono"]);
}

/// The fixed-pitch flag alone does not make a font listed: an icon font may set it and has no letters, and a font
/// whose letters differ in width is not monospace whatever it says.
#[test]
fn the_glyph_widths_decide_not_the_flag() {
    let dir = tempfile::tempdir().unwrap();
    let icons = Spec { names: leak(&[(1, "Fixture Icons")]), chars: 0xe000..=0xe0ff, width: |_| 1000, fixed: true };
    put(dir.path(), "Icons.ttf", face(&icons, 0));
    put(dir.path(), "Liar.ttf", face(&Spec { fixed: true, ..proportional("Fixture Liar") }, 0));
    put(dir.path(), "Honest.ttf", face(&Spec { fixed: false, ..mono("Fixture Honest") }, 0));
    assert_eq!(scan(&[dir.path().into()], soon()), ["Fixture Honest"]);
}

#[test]
fn the_typographic_family_is_preferred_and_hidden_families_are_not_listed() {
    let dir = tempfile::tempdir().unwrap();
    let light = leak(&[(1, "Fixture Mono Light"), (16, "Fixture Mono")]);
    put(dir.path(), "Light.ttf", face(&Spec { names: light, ..mono("") }, 0));
    put(dir.path(), "Hidden.ttf", face(&mono(".Fixture System Mono"), 0));
    assert_eq!(scan(&[dir.path().into()], soon()), ["Fixture Mono"]);
}

/// A Nerd Font's Propo family has monospace letters and proportional icons: not for a terminal, so not listed.
#[test]
fn a_nerd_font_propo_family_is_not_listed() {
    let dir = tempfile::tempdir().unwrap();
    put(dir.path(), "Hack.ttf", face(&mono("Fixture Nerd Font"), 0));
    put(dir.path(), "HackMono.ttf", face(&mono("Fixture Nerd Font Mono"), 0));
    put(dir.path(), "HackPropo.ttf", face(&mono("Fixture Nerd Font Propo"), 0));
    assert_eq!(scan(&[dir.path().into()], soon()), ["Fixture Nerd Font", "Fixture Nerd Font Mono"]);
}

#[test]
fn a_damaged_file_is_skipped() {
    let dir = tempfile::tempdir().unwrap();
    let mut cut = face(&mono("Fixture Cut"), 0);
    cut.truncate(cut.len() / 2);
    put(dir.path(), "Cut.ttf", cut);
    put(dir.path(), "Junk.ttf", b"not a font at all".to_vec());
    let mut lying = b"ttcf".to_vec();
    lying.extend([0, 1, 0, 0, 0xff, 0xff, 0xff, 0xff]);
    put(dir.path(), "Lying.ttc", lying);
    put(dir.path(), "Fine.ttf", face(&mono("Fixture Mono"), 0));
    assert_eq!(scan(&[dir.path().into()], soon()), ["Fixture Mono"]);
}

#[test]
fn the_scan_stops_at_its_deadline() {
    let dir = tempfile::tempdir().unwrap();
    put(dir.path(), "Mono.ttf", face(&mono("Fixture Mono"), 0));
    assert_eq!(super::scan(&[dir.path().into()], Instant::now()), Scan { families: vec![], complete: false });
}

/// A scan the test drives: it hands over each family sent on its channel, and ends (complete or not) when the
/// channel sends `None` with the answer.
/// A family found, or the end of the scan and whether it looked everywhere.
type Step = Result<String, bool>;
/// A scan, as `answer` takes it.
type Scanner = Box<dyn FnOnce(&mut dyn FnMut(String)) -> bool + Send>;

fn driven(scans: &Arc<Mutex<u32>>) -> (mpsc::Sender<Step>, Scanner) {
    let (tx, rx) = mpsc::channel::<Step>();
    let scans = scans.clone();
    let scan = move |found: &mut dyn FnMut(String)| {
        *scans.lock().unwrap() += 1;
        loop {
            match rx.recv_timeout(Duration::from_secs(10)).expect("the test drives the scan") {
                Ok(family) => found(family),
                Err(complete) => return complete,
            }
        }
    };
    (tx, Box::new(scan))
}

/// Waits (at most 10 s) until `kept` holds no running scan.
fn settled(kept: &Arc<Mutex<Kept>>) {
    let until = Instant::now() + Duration::from_secs(10);
    while kept.lock().unwrap().scanning {
        assert!(Instant::now() < until, "the scan ended");
        std::thread::sleep(Duration::from_millis(1));
    }
}

/// A call never waits for the folders: it answers what was found so far while a scan runs, starts no second scan,
/// keeps what a scan cut short found and scans again on the next call, and stops scanning once one looked everywhere.
#[test]
fn a_call_answers_at_once_and_a_short_scan_is_tried_again() {
    let kept = Arc::new(Mutex::new(Kept::default()));
    let scans = Arc::new(Mutex::new(0));
    let (first, scan) = driven(&scans);
    let started = Instant::now();
    assert_eq!(answer(&kept, scan), Vec::<String>::new(), "nothing found yet, and no waiting for it");
    first.send(Ok("Menlo".into())).unwrap();
    let until = Instant::now() + Duration::from_secs(10);
    while kept.lock().unwrap().found.is_empty() {
        assert!(Instant::now() < until);
        std::thread::sleep(Duration::from_millis(1));
    }
    let (unused, second_scan) = driven(&scans);
    assert_eq!(answer(&kept, second_scan), ["Menlo"], "what was found so far, while the scan runs");
    assert!(started.elapsed() < Duration::from_secs(1), "neither call waited for the scan");
    drop(unused);
    first.send(Err(false)).unwrap();
    settled(&kept);
    assert_eq!(*scans.lock().unwrap(), 1, "no second scan while one ran");

    let (again, scan) = driven(&scans);
    assert_eq!(answer(&kept, scan), ["Menlo"], "a short scan's families are kept, and the next call scans again");
    again.send(Ok("MesloLGS NF".into())).unwrap();
    again.send(Err(true)).unwrap();
    settled(&kept);
    assert_eq!(*scans.lock().unwrap(), 2);
    let (never, scan) = driven(&scans);
    assert_eq!(answer(&kept, scan), ["Menlo", "MesloLGS NF"]);
    drop(never);
    std::thread::sleep(Duration::from_millis(20));
    assert_eq!(*scans.lock().unwrap(), 2, "a complete list is not scanned again");
}

/// Prints what this machine has: `cargo test -p agentloft-daemon --lib this_machines_fonts -- --ignored --nocapture`.
#[test]
#[ignore = "reads this machine's font folders"]
fn this_machines_fonts() {
    let home = std::env::var_os("HOME").map(std::path::PathBuf::from);
    let started = Instant::now();
    let found = super::scan(&super::folders(home.as_deref()), started + super::SCAN_LIMIT);
    let ms = started.elapsed().as_millis();
    println!(
        "{} families in {ms} ms (complete: {}):\n{}",
        found.families.len(),
        found.complete,
        found.families.join("\n")
    );
    assert!(!found.families.is_empty());
}
