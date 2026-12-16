use super::*;

fn scan_all(s: &mut Scanner, mut bytes: &[u8]) -> Vec<Event> {
    let mut events = Vec::new();
    while !bytes.is_empty() {
        let (n, event) = s.scan(bytes);
        events.extend(event);
        bytes = &bytes[n..];
    }
    events
}

#[test]
fn the_tail_is_the_unfinished_sequence() {
    let mut s = Scanner::new(24);
    assert_eq!(s.scan(b"ab\x1b[3"), (5, None));
    assert_eq!(s.tail(), b"\x1b[3");
    s.scan(b"1m");
    assert_eq!(s.tail(), b"", "a finished sequence leaves no tail");
}

#[test]
fn the_tail_leaves_out_controls_already_executed() {
    let mut s = Scanner::new(24);
    s.scan(b"\x1b[1\r;2");
    assert_eq!(s.tail(), b"\x1b[1;2", "the CR inside the sequence acted already and must not act again");
}

#[test]
fn the_tail_keeps_a_cut_character() {
    let mut s = Scanner::new(24);
    s.scan("x\u{2022}".as_bytes().split_last().unwrap().1);
    assert_eq!(s.tail(), b"\xe2\x80");
    s.scan(b"\xa2");
    assert_eq!(s.tail(), b"");
    assert!(s.joins, "a printed character can be joined");
    s.scan(b"\r");
    assert!(!s.joins, "a control ends that");
}

#[test]
fn a_long_string_tail_is_capped() {
    let mut s = Scanner::new(24);
    let mut title = b"\x1b]0;".to_vec();
    title.extend(std::iter::repeat_n(b'x', 3 * TAIL_CAP));
    s.scan(&title);
    assert!(s.tail().len() <= TAIL_CAP, "{}", s.tail().len());
    assert!(s.tail().starts_with(b"\x1b]0;"));
}

#[test]
fn scroll_regions_follow_xterm_js() {
    let mut s = Scanner::new(24);
    s.scan(b"\x1b[3;10r");
    assert_eq!(s.region(), Some((2, 9)));
    s.scan(b"\x1b[10;3r");
    assert_eq!(s.region(), Some((2, 9)), "top not above bottom: ignored");
    s.scan(b"\x1b[r");
    assert_eq!(s.region(), None, "the full screen is no region");
    s.scan(b"\x1b[2;5r");
    s.resize(30);
    assert_eq!(s.region(), None, "a resize resets it");
}

#[test]
fn each_screen_has_its_own_region() {
    let mut s = Scanner::new(24);
    s.scan(b"\x1b[2;5r");
    let events = scan_all(&mut s, b"\x1b[?1049h\x1b[3;6r");
    assert_eq!(events, vec![Event::AltEnter(AltVariant::SaveCursor)]);
    assert_eq!((s.normal_region, s.region()), (Some((1, 4)), Some((2, 5))));
    s.scan(b"\x1b[?1049l");
    assert_eq!(s.region(), Some((1, 4)), "leaving the alternate screen drops its region");
    assert!(scan_all(&mut s, b"\x1b[?1047h\x1b[?47h").contains(&Event::AltEnter(AltVariant::Clear)));
}

#[test]
fn shift_sync_and_modes_are_tracked() {
    let mut s = Scanner::new(24);
    s.scan(b"\x0e\x1b[?2026h\x1b[?1002;1006h\x1b[4h\x1b[?7l");
    assert!(s.shift_out && s.sync && s.insert && !s.autowrap);
    assert_eq!((s.mouse, s.mouse_encoding), (MouseMode::Drag, MouseEncoding::Sgr));
    s.scan(b"\x1b[?1000l");
    assert_eq!(s.mouse, MouseMode::Off, "resetting any tracking mode turns tracking off, as in xterm.js");
    s.scan(b"\x0f\x1b[?2026l");
    assert!(!s.shift_out && !s.sync);
    s.scan(b"\x1bc");
    assert!(s.autowrap && !s.insert, "RIS resets");
}

#[test]
fn queries_and_fixups_are_events() {
    let mut s = Scanner::new(24);
    let events = scan_all(
        &mut s,
        b"\x1b[c\x1b[>c\x1b[5n\x1b[6n\x1b[?6n\x1b[?25$p\x1b[4$p\x1bP$qm\x1b\\\x1b]11;?\x07\x1b]10;?\x1b\\\x1b[?6l\x1b[2J\x1b[K",
    );
    assert_eq!(
        events,
        vec![
            Event::Query(Query::PrimaryAttributes),
            Event::Query(Query::SecondaryAttributes),
            Event::Query(Query::Status),
            Event::Query(Query::CursorPosition),
            Event::Query(Query::ExtendedCursorPosition),
            Event::Query(Query::Mode { private: true, mode: 25 }),
            Event::Query(Query::Mode { private: false, mode: 4 }),
            Event::Query(Query::Setting("m".into())),
            Event::Query(Query::Color { which: vec![11], bel: true }),
            Event::Query(Query::Color { which: vec![10], bel: false }),
            Event::OriginReset,
            Event::Erase { display: true, mode: 2 },
            Event::Erase { display: false, mode: 0 },
        ]
    );
    assert!(scan_all(&mut s, b"\x1b[?u\x1b[>q\x1b[>0q\x1b]10;#fff\x07").is_empty(), "not answered, not a query");
}

/// A 500x200 grid where every cell has a new RGB foreground and background, fed `lines` lines.
fn colourful(lines: usize) -> crate::terminal::grid::AlacrittyGrid {
    use crate::terminal::Grid;
    let (cols, rows) = (500u16, 200u16);
    let mut g = crate::terminal::grid::AlacrittyGrid::new(cols, rows);
    let mut n: u32 = 0;
    for i in 0..lines {
        // Between lines, not after the last: `lines` lines fill the screen and scroll `lines - rows` into the history.
        let mut s = String::from(if i > 0 { "\r\n" } else { "" });
        for _ in 0..cols {
            n = n.wrapping_add(7919);
            let (a, b, c) = ((n % 251) as u8, ((n / 251) % 251) as u8, ((n / 63001) % 251) as u8);
            s.push_str(&format!("\x1b[38;2;{a};{b};{c};48;2;{c};{a};{b}mx"));
        }
        g.feed(s.as_bytes());
    }
    g
}

/// `model` without its oldest `n` lines of the normal screen.
fn without_oldest(model: &Model, n: usize) -> Model {
    let mut m = model.clone();
    m.normal.lines.drain(..n);
    m
}

fn history(model: &Model) -> usize {
    model.normal.lines.len() - model.rows as usize
}

#[test]
fn worst_case_500x200_full_scrollback_is_under_8_mib() {
    let model = colourful(SCROLLBACK_LINES + 300).model();
    assert_eq!(history(&model), SCROLLBACK_LINES, "a full scrollback");
    assert!(encode(&model).len() > BUDGET, "the case needs trimming");
    let bytes = encode_within(&model, BUDGET);
    assert!(bytes.len() <= BUDGET, "{} bytes", bytes.len());
    // Only scrollback went: the result is the model with some of its oldest lines dropped, the screen whole.
    let h = history(&model);
    let halvings = std::iter::successors(Some(h), |&k| (k > 0).then_some(k / 2));
    let kept = halvings.into_iter().find(|&k| encode(&without_oldest(&model, h - k)) == bytes);
    assert!(kept.is_some(), "the snapshot is the model minus its oldest scrollback lines");
}

#[test]
fn a_trimmed_snapshot_equals_encode_of_the_trimmed_model() {
    let model = colourful(260).model();
    assert_eq!(history(&model), 60);
    // A budget the screen and 20 lines fit, but not 30: halving keeps 60, 30, then 15 lines.
    let per_line = |n: usize| encode(&without_oldest(&model, history(&model) - n)).len();
    let max = (per_line(20) + per_line(30)) / 2;
    assert_eq!(encode_within(&model, max), encode(&without_oldest(&model, 45)));
    // Under the budget, nothing is dropped.
    assert_eq!(encode_within(&model, usize::MAX), encode(&model));
}

#[test]
fn behind_the_alternate_screen_the_normal_screen_goes_last() {
    use crate::terminal::Grid;
    let mut g = colourful(220);
    g.feed(b"\x1b[?1049hon the alt screen");
    let model = g.model();
    let no_history = encode(&without_oldest(&model, history(&model)));
    let alone = encode(&without_oldest(&model, model.normal.lines.len()));
    assert!(alone.len() < no_history.len());
    let max = (alone.len() + no_history.len()) / 2;
    assert_eq!(encode_within(&model, max), alone, "the normal screen's rows dropped, the alt screen whole");
}

#[test]
fn a_screen_over_the_budget_is_sent_whole() {
    let model = colourful(200).model();
    assert_eq!(encode_within(&model, 10), encode(&model), "no history to drop: the screen as it is");
}

#[test]
fn osc_0_and_2_set_the_title_and_other_oscs_do_not() {
    let mut s = Scanner::new(24);
    scan_all(&mut s, b"\x1b]2;build \xc3\xa9tape\x07");
    assert_eq!(s.take_title().as_deref(), Some("build \u{e9}tape"));
    assert_eq!(s.take_title(), None, "taken once");
    // Split across reads, ended by ST.
    scan_all(&mut s, b"\x1b]0;vi");
    assert_eq!(s.take_title(), None, "not ended yet");
    scan_all(&mut s, b"m\x1b\\");
    assert_eq!(s.take_title().as_deref(), Some("vim"));
    // Only the last of several is kept.
    scan_all(&mut s, b"\x1b]2;one\x07\x1b]2;two\x07");
    assert_eq!(s.take_title().as_deref(), Some("two"));
    for other in [&b"\x1b]1;icon\x07"[..], b"\x1b]20;x\x07", b"\x1b]11;?\x07", b"\x1b];x\x07", b"\x1b]02x;y\x07"] {
        scan_all(&mut s, other);
        assert_eq!(s.take_title(), None, "{:?}", String::from_utf8_lossy(other));
    }
    // An aborted OSC sets nothing.
    scan_all(&mut s, b"\x1b]2;gone\x18");
    assert_eq!(s.take_title(), None);
}

#[test]
fn a_long_title_is_cut_on_a_character_boundary() {
    let mut s = Scanner::new(24);
    let mut osc = b"\x1b]2;a".to_vec();
    for _ in 0..MAX_TITLE {
        osc.extend_from_slice("\u{e9}".as_bytes());
    }
    osc.push(0x07);
    scan_all(&mut s, &osc);
    let title = s.take_title().unwrap();
    assert!(title.len() <= MAX_TITLE && title.len() >= MAX_TITLE - 1, "{}", title.len());
    assert!(!title.contains('\u{fffd}'));
}
