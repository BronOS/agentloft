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
