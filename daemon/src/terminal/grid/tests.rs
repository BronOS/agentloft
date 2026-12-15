use super::*;

#[test]
fn queries_are_answered_in_order() {
    let mut g = AlacrittyGrid::new(20, 5);
    let replies = g.feed(b"ab\x1b[6n\x1b[c\x1b[5n\x1b[?2026h\x1b[?2026$p\x1b[?u\x1b[>q");
    assert_eq!(String::from_utf8(replies).unwrap(), "\x1b[1;3R\x1b[?1;2c\x1b[0n\x1b[?2026;1$y");
}
