use std::os::unix::fs::symlink;

use super::*;
use PictureKind::{Card, Screenshot};

fn chunk(kind: &[u8; 4], data: &[u8]) -> Vec<u8> {
    let body = [&kind[..], data].concat();
    let mut crc = flate2::Crc::new();
    crc.update(&body);
    [&(data.len() as u32).to_be_bytes()[..], &body, &crc.sum().to_be_bytes()].concat()
}

/// A grey PNG of `w` by `h` pixels, with `more` chunks before its picture.
fn png_with(w: u32, h: u32, more: &[Vec<u8>]) -> Vec<u8> {
    use std::io::Write as _;
    let mut z = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::fast());
    z.write_all(&vec![0; h as usize * (1 + w as usize)]).unwrap();
    let head = [&w.to_be_bytes()[..], &h.to_be_bytes(), &[8, 0, 0, 0, 0]].concat();
    let idat = chunk(b"IDAT", &z.finish().unwrap());
    [b"\x89PNG\r\n\x1a\n".to_vec(), chunk(b"IHDR", &head), more.concat(), idat, chunk(b"IEND", b"")].concat()
}

fn png_of(w: u32, h: u32) -> Vec<u8> {
    png_with(w, h, &[])
}

#[test]
fn a_whole_png_within_the_limits_is_a_picture_and_nothing_else_is() {
    let good = png_of(1280, 800);
    assert_eq!(check(&good, Card), Ok((1280, 800)));
    assert_eq!(check(&good, Screenshot), Ok((1280, 800)));
    // By its bytes, whatever it is called.
    for not in [&b""[..], b"GIF89a", b"<svg xmlns='http://www.w3.org/2000/svg'/>", b"\xff\xd8\xff\xe0", &good[..8]] {
        assert_eq!(check(not, Card), Err(Why::NotPng));
    }
    // Whole: not cut off anywhere, nothing after it, no byte of it changed.
    for end in [good.len() - 1, good.len() - 12, 40, 20] {
        assert_eq!(check(&good[..end], Card), Err(Why::NotPng), "{end}");
    }
    assert_eq!(check(&[&good[..], b"<script>"].concat(), Card), Err(Why::NotPng));
    let mut bent = good.clone();
    bent[60] ^= 1;
    assert_eq!(check(&bent, Card), Err(Why::NotPng));
    // A length past the end of all numbers.
    let mut long = good.clone();
    long[8..12].copy_from_slice(&[0xff; 4]);
    assert_eq!(check(&long, Card), Err(Why::NotPng));
    // Whole, with nothing in its picture.
    let head = [&1280u32.to_be_bytes()[..], &800u32.to_be_bytes(), &[8, 0, 0, 0, 0]].concat();
    let ends = [chunk(b"IHDR", &head), chunk(b"IDAT", b""), chunk(b"IEND", b"")].concat();
    assert_eq!(check(&[&good[..8], &ends].concat(), Card), Err(Why::NotPng));
    let moving = png_with(1280, 800, &[chunk(b"acTL", &[0, 0, 0, 2, 0, 0, 0, 0])]);
    assert_eq!(check(&moving, Card), Err(Why::Animated));
}

#[test]
fn a_picture_has_neither_too_many_pixels_nor_too_few_nor_too_many_bytes() {
    let sizes: [(_, u32, u32, _); 10] = [
        (Card, 320, 200, true),
        (Card, 319, 200, false),
        (Card, 2560, 1600, true),
        (Card, 2561, 1600, false),
        (Card, 800, 1601, false),
        (Card, 100_000, 100_000, false),
        (Screenshot, 3840, 2400, true),
        (Screenshot, 2400, 3840, true),
        (Screenshot, 3841, 100, false),
        (Screenshot, 3000, 3000, false),
    ];
    for (kind, w, h, ok) in sizes {
        // Told from the header: none of the pixels are drawn.
        let mut bytes = png_of(1, 1);
        let head = [&w.to_be_bytes()[..], &h.to_be_bytes(), &[8, 0, 0, 0, 0]].concat();
        bytes.splice(8..33, chunk(b"IHDR", &head));
        assert_eq!(check(&bytes, kind), if ok { Ok((w, h)) } else { Err(Why::Pixels(w, h)) }, "{kind:?} {w}x{h}");
    }
    let filled = |n: usize| png_with(640, 400, &[chunk(b"tEXt", &vec![b'a'; n])]);
    let over = CARD.bytes as usize + 1 - filled(0).len();
    assert_eq!(check(&filled(over), Card), Err(Why::Bytes));
    assert_eq!(check(&filled(over - 1), Card), Ok((640, 400)));
    assert_eq!(check(&filled(over), Screenshot), Ok((640, 400)));
}

/// A package, what is told of its pictures, and the lines of its log.
struct World {
    dir: tempfile::TempDir,
    pictures: Pictures,
    lines: Arc<Mutex<Vec<String>>>,
}

impl World {
    fn new() -> World {
        let lines = Arc::new(Mutex::new(Vec::new()));
        let to = lines.clone();
        let note: Note = Arc::new(move |_, line| to.lock().unwrap().push(line.to_string()));
        World {
            dir: tempfile::tempdir().unwrap(),
            pictures: Pictures { never: None, note, told: Mutex::default() },
            lines,
        }
    }

    fn package(&self) -> PathBuf {
        self.dir.path().join("pkg")
    }

    fn put(&self, name: &str, bytes: &[u8]) {
        std::fs::create_dir_all(self.package()).unwrap();
        std::fs::write(self.package().join(name), bytes).unwrap();
    }

    fn card(&self) -> Option<Picture> {
        let told = self.pictures.of(&PluginId("dev.a.b".into()), &self.package(), true).and_then(|p| p.card);
        // What may be fetched is what was told of.
        let bytes = self.pictures.file(self.package(), true, Card).bytes();
        assert_eq!(told.is_some(), bytes.is_some());
        told
    }

    fn lines(&self) -> Vec<String> {
        std::mem::take(&mut self.lines.lock().unwrap())
    }
}

#[test]
fn a_picture_is_told_of_with_its_size_and_a_changed_one_anew() {
    let w = World::new();
    w.put("plugin.json", b"{}");
    assert_eq!((w.card(), w.lines()), (None, vec![]), "none, and that is no fault");
    w.put("card.png", &png_of(640, 400));
    let first = w.card().unwrap();
    assert_eq!((first.width, first.height), (640, 400));
    assert_eq!(w.card(), Some(first.clone()));
    w.put("card.png", &png_of(1280, 800));
    let second = w.card().unwrap();
    assert!(second.width == 1280 && second.revision != first.revision);
    assert_eq!(w.lines(), Vec::<String>::new());
    let all = w.pictures.of(&PluginId("dev.a.b".into()), &w.package(), true).unwrap();
    assert_eq!(all.screenshot, None);
}

#[test]
fn a_wrong_picture_is_none_with_one_line_in_the_log() {
    let w = World::new();
    w.put("card.png", b"GIF89a");
    assert_eq!((w.card(), w.card()), (None, None));
    assert_eq!(w.lines(), ["card.png is not shown: it is not a whole PNG"]);
    // A larger file is not read at all.
    let huge = File::create(w.package().join("card.png")).unwrap();
    huge.set_len(1 << 40).unwrap();
    assert_eq!((w.card(), w.card()), (None, None));
    assert_eq!(w.lines(), ["card.png is not shown: it is above 512 KiB"]);
    w.put("card.png", &png_of(64, 40));
    assert_eq!(w.card(), None);
    assert_eq!(
        w.lines(),
        ["card.png is not shown: it has 64x40 pixels; it needs at least 320x200 and at most 2560x1600"]
    );
    w.put("card.png", &png_of(640, 400));
    assert!(w.card().is_some() && w.lines().is_empty());
}

#[test]
fn only_a_file_of_the_package_itself_is_a_picture() {
    let w = World::new();
    w.put("real.png", &png_of(640, 400));
    let card = w.package().join("card.png");
    let outside = w.dir.path().join("outside.png");
    std::fs::write(&outside, png_of(640, 400)).unwrap();
    for to in [PathBuf::from("real.png"), PathBuf::from("../outside.png"), outside] {
        symlink(&to, &card).unwrap();
        assert_eq!((w.card(), w.card()), (None, None), "{}", to.display());
        std::fs::remove_file(&card).unwrap();
        assert_eq!(w.lines().len(), 1);
        // Forgotten with the file, so the next one is a fault of its own.
        assert_eq!(w.card(), None);
    }
    std::fs::create_dir(&card).unwrap();
    assert_eq!((w.card(), w.lines().len()), (None, 1));
    std::fs::remove_dir(&card).unwrap();
    assert_eq!(w.card(), None);
    // A pipe nobody writes to holds nobody up.
    let name = std::ffi::CString::new(card.to_str().unwrap()).unwrap();
    // SAFETY: a valid C string.
    assert_eq!(unsafe { libc::mkfifo(name.as_ptr(), 0o600) }, 0);
    assert_eq!((w.card(), w.lines().len()), (None, 1));
}

/// What ships is shown: every bundled plugin has a card, and the screenshots there are may be shown.
#[test]
fn every_bundled_plugin_has_a_card() {
    let bundled = Path::new(env!("CARGO_MANIFEST_DIR")).join("../bundled");
    let mut plugins = 0;
    for dir in std::fs::read_dir(bundled).unwrap().map(|e| e.unwrap().path()) {
        if !dir.join("plugin.json").is_file() {
            continue;
        }
        plugins += 1;
        let look = |kind| std::fs::read(dir.join(file_name(kind))).ok().map(|bytes| check(&bytes, kind));
        assert_eq!(look(Card), Some(Ok((1280, 800))), "{}", dir.display());
        assert!(look(Screenshot).is_none_or(|s| s.is_ok()), "{}", dir.display());
    }
    assert!(plugins >= 6);
}
