use super::*;

#[test]
fn the_tail_is_the_unfinished_sequence() {
    let mut s = Scanner::new(24);
    assert_eq!(s.scan(b"ab\x1b[3"), (5, None));
    assert_eq!(s.tail(), b"\x1b[3");
}
