//! Fonts built here, byte by byte, with only the tables the scan reads: no font file is checked in, and each test
//! says exactly what its fonts are.

use std::path::Path;
use std::time::{Duration, Instant};

use std::sync::Mutex;

use super::{Scan, remember};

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

/// A scan cut short is answered but not kept: the next call scans again, and only a complete answer is kept.
#[test]
fn only_a_complete_scan_is_kept() {
    let kept = Mutex::new(None);
    let scans = std::cell::Cell::new(0);
    let answer = |families: &[&str], complete| {
        scans.set(scans.get() + 1);
        Scan { families: families.iter().map(|f| f.to_string()).collect(), complete }
    };
    assert_eq!(remember(&kept, || answer(&["Menlo"], false)), ["Menlo"]);
    assert_eq!(remember(&kept, || answer(&["Menlo", "MesloLGS NF"], true)), ["Menlo", "MesloLGS NF"]);
    assert_eq!(remember(&kept, || answer(&["never asked"], true)), ["Menlo", "MesloLGS NF"]);
    assert_eq!(scans.get(), 2);
}

/// Prints what this machine has: `cargo test -p agentloft-daemon --lib this_machines_fonts -- --ignored --nocapture`.
#[test]
#[ignore = "reads this machine's font folders"]
fn this_machines_fonts() {
    let started = Instant::now();
    let found = super::families();
    println!("{} families in {} ms:\n{}", found.len(), started.elapsed().as_millis(), found.join("\n"));
    assert!(!found.is_empty());
}
