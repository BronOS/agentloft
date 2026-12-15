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
