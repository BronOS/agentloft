use super::*;

#[test]
fn queries_are_answered_in_order() {
    let mut g = AlacrittyGrid::new(20, 5);
    let replies = g.feed(b"ab\x1b[6n\x1b[c\x1b[5n\x1b[?2026h\x1b[?2026$p\x1b[?u\x1b[>q");
    assert_eq!(String::from_utf8(replies).unwrap(), "\x1b[1;3R\x1b[?1;2c\x1b[0n\x1b[?2026;1$y");
}

#[test]
fn a_character_split_across_feeds_is_kept() {
    let text = "a\u{e9}b\u{2022}c\u{1f600}d\x1b[1;9H\u{e9}\u{ab} \u{bb}";
    let bytes = text.as_bytes();
    for split in 0..=bytes.len() {
        for second in split..=bytes.len() {
            let mut grid = AlacrittyGrid::new(20, 3);
            grid.feed(&bytes[..split]);
            grid.feed(&bytes[split..second]);
            grid.feed(&bytes[second..]);
            let shown = grid.screen_text();
            assert!(
                shown.starts_with("a\u{e9}b\u{2022}c\u{1f600} d\u{e9}\u{ab} \u{bb}"),
                "split at {split} and {second}: {shown:?}"
            );
        }
    }
}

/// Each query the daemon answers, through `Grid::feed` on each grid, with the answer xterm.js 6 gives.
#[test]
fn every_query_is_answered_through_feed() {
    let cases: [(&[u8], &str); 12] = [
        (b"\x1b[c", "\x1b[?1;2c"),
        (b"\x1b[>c", "\x1b[>0;276;0c"),
        (b"\x1b[5n", "\x1b[0n"),
        (b"\x1b[2;3H\x1b[6n", "\x1b[2;3R"),
        (b"\x1b[2;3H\x1b[?6n", "\x1b[?2;3R"),
        (b"\x1b[?1049h\x1b[?1049$p", "\x1b[?1049;1$y"),
        (b"\x1b[4$p", "\x1b[4;2$y"),
        (b"\x1b[2;4r\x1bP$qr\x1b\\", "\x1bP1$r2;4r\x1b\\"),
        (b"\x1b]10;?\x07", "\x1b]10;rgb:ffff/ffff/ffff\x07"),
        (b"\x1b]11;?\x1b\\", "\x1b]11;rgb:0000/0000/0000\x1b\\"),
        (b"\x1b]12;?\x07", "\x1b]12;rgb:ffff/ffff/ffff\x07"),
        (b"\x1b[?u\x1b[>q\x1b[>0q", ""),
    ];
    for name in ["alacritty", "vt100"] {
        for (stream, answer) in cases {
            let mut grid = by_name(name, 20, 5).unwrap();
            let replies = grid.feed(stream);
            assert_eq!(String::from_utf8(replies).unwrap(), answer, "{name}: {stream:?}");
        }
    }
}

#[test]
fn a_query_split_across_feeds_is_answered_once() {
    let mut grid = by_name("alacritty", 20, 5).unwrap();
    assert!(grid.feed(b"\x1b[").is_empty());
    assert_eq!(grid.feed(b"6n"), b"\x1b[1;1R");
}

#[test]
fn erasing_the_normal_screen_keeps_it_out_of_the_scrollback() {
    // xterm.js erases in place; alacritty would scroll the screen into the scrollback.
    let mut grid = AlacrittyGrid::new(10, 3);
    grid.feed(b"one\r\ntwo\r\nthree\x1b[2J");
    let model = grid.model();
    assert_eq!(model.normal.lines.len(), 3, "no line went to the scrollback");
    assert!(model.normal.lines.iter().all(|l| l.cells.iter().all(Cell::is_blank)));
}

#[test]
fn erasing_at_a_pending_wrap_erases_the_last_column() {
    let mut grid = AlacrittyGrid::new(4, 2);
    grid.feed(b"abcd\x1b[K");
    let model = grid.model();
    let cursor = &model.normal.cursor;
    assert_eq!((cursor.col, cursor.pending_wrap), (3, false), "xterm.js moves back onto the last column");
    assert!(model.normal.lines[0].cells[3].is_blank());
}

#[test]
fn vt100_keeps_the_scrollback_in_order() {
    let mut grid = Vt100Grid::new(10, 2);
    grid.feed(b"1\r\n2\r\n3\r\n4");
    let text: Vec<char> = grid.model().normal.lines.iter().map(|l| l.cells[0].ch).collect();
    assert_eq!(text, ['1', '2', '3', '4']);
}

#[test]
fn a_wide_character_in_one_column_does_not_panic() {
    for name in ["alacritty", "vt100"] {
        let mut grid = by_name(name, 80, 24).expect("a grid");
        grid.resize(1, 24);
        grid.feed("中a😀\r\n中".as_bytes());
        assert!(grid.size().0 >= 2, "{name}: a wide character needs two columns");
        grid.snapshot();
        let mut fresh = by_name(name, 1, 24).expect("a grid");
        fresh.feed("中".as_bytes());
        assert!(fresh.size().0 >= 2, "{name}: a new grid has two columns at least");
    }
}

/// xterm.js keeps its cursor-blink option through a reset, so a snapshot says it either way: a client that saw `?12h`
/// before a resync must not keep blinking.
#[test]
fn a_snapshot_sets_the_cursor_blink_either_way() {
    let grids: [Box<dyn Fn() -> Box<dyn Grid>>; 2] =
        [Box::new(|| Box::new(AlacrittyGrid::new(20, 3))), Box::new(|| Box::new(Vt100Grid::new(20, 3)))];
    for make in grids {
        let has = |g: &dyn Grid, s: &str| g.snapshot().windows(s.len()).any(|w| w == s.as_bytes());
        let mut grid = make();
        assert!(has(&*grid, "\x1b[?12l") && !has(&*grid, "\x1b[?12h"));
        grid.feed(b"\x1b[?12h");
        assert!(has(&*grid, "\x1b[?12h") && !has(&*grid, "\x1b[?12l"));
    }
}

/// A character with more combining marks than a cell keeps: the first ones, up to the cap.
#[test]
fn a_cell_keeps_at_most_the_capped_combining_marks() {
    let acute = char::from_u32(0x301).expect("a combining acute accent");
    let mut text = String::from("a");
    text.extend(std::iter::repeat_n(acute, 100));
    let first = |m: crate::terminal::snapshot::Model| {
        let history = m.normal.lines.len() - m.rows as usize;
        m.normal.lines[history].cells[0].combining.clone().unwrap_or_default().chars().count()
    };
    let mut alacritty = AlacrittyGrid::new(20, 4);
    alacritty.feed(text.as_bytes());
    assert_eq!(first(alacritty.model()), crate::terminal::snapshot::MAX_COMBINING);
    let mut vt100 = Vt100Grid::new(20, 4);
    vt100.feed(text.as_bytes());
    assert!(first(vt100.model()) <= crate::terminal::snapshot::MAX_COMBINING);
}
