use std::collections::BTreeMap;

use proptest::prelude::*;

use super::*;

const A: TerminalId = TerminalId(1);
const B: TerminalId = TerminalId(2);

fn room() -> Book {
    let mut b = Book::default();
    assert!(b.join(A, Member::new("lead".into(), true)));
    assert!(b.join(B, Member::new("tester".into(), false)));
    b
}

fn tell(terminal: TerminalId, unread: usize) -> Vec<Do> {
    vec![Do::Tell { terminal, unread }]
}

#[test]
fn one_line_waits_and_its_count_follows() {
    let mut b = room();
    assert_eq!(b.send(B, 1), Ok(tell(B, 1)));
    assert_eq!(b.send(B, 2), Ok(tell(B, 2)));
    assert_eq!(b.read(B, &[1]), tell(B, 1));
    assert_eq!(b.read(B, &[2]), vec![Do::Withdraw { terminal: B }]);
}

#[test]
fn a_member_told_and_silent_is_told_again_only_by_news_or_the_person() {
    let mut b = room();
    b.send(B, 1).unwrap();
    assert_eq!(b.typed(B, Some(100)), vec![]);
    assert!(b.members()[&B].told());
    assert_eq!(b.deliver_now(B), tell(B, 1));
    b.typed(B, Some(100));
    assert_eq!(b.send(B, 2), Ok(tell(B, 2)));
}

#[test]
fn the_limit_pauses_and_resume_tells_everyone() {
    let mut b = room();
    b.send(A, 1).unwrap();
    b.send(B, 2).unwrap();
    assert_eq!(b.typed(A, Some(1)), vec![Do::Withdraw { terminal: B }]);
    assert_eq!(b.paused(), Some(Paused::Limit));
    // Sending and reading go on in a paused room; nobody is told.
    assert_eq!(b.send(B, 3), Ok(vec![]));
    assert_eq!(b.deliver_now(B), vec![]);
    assert_eq!(b.resume(), vec![Do::Tell { terminal: A, unread: 1 }, Do::Tell { terminal: B, unread: 2 }]);
}

#[test]
fn the_person_s_enter_starts_the_count_again_and_no_limit_never_pauses() {
    let mut b = room();
    for seq in 0..5 {
        b.send(B, seq).unwrap();
        b.typed(B, Some(2));
        b.person_acted();
    }
    assert_eq!(b.paused(), None);
    for seq in 5..50 {
        b.send(B, seq).unwrap();
        b.typed(B, None);
    }
    assert_eq!(b.paused(), None);
}

#[test]
fn automatic_delivery_off_holds_until_the_person_asks() {
    let mut b = room();
    assert_eq!(b.set_auto(B, false), vec![]);
    assert_eq!(b.send(B, 1), Ok(vec![]));
    assert_eq!(b.deliver_now(B), tell(B, 1));
    b.typed(B, None);
    assert_eq!(b.send(B, 2), Ok(vec![]));
    assert_eq!(b.set_auto(B, true), tell(B, 2));
}

#[test]
fn a_restart_keeps_the_unread_and_waits_for_resume() {
    let kept = Member::new("tester".into(), false);
    let mut b = Book::restored([(B, kept, vec![4, 5])]);
    assert_eq!(b.paused(), Some(Paused::Restart));
    assert_eq!(b.resume(), tell(B, 2));
}

#[test]
fn names_are_unique_and_a_full_queue_refuses() {
    let mut b = room();
    assert!(!b.join(TerminalId(3), Member::new("lead".into(), false)));
    assert!(!b.join(A, Member::new("other".into(), false)));
    for seq in 0..MAX_UNREAD as u64 {
        b.send(B, seq).unwrap();
    }
    assert_eq!(b.send(B, 999), Err(NotSent::Full));
    assert_eq!(b.send(TerminalId(9), 1), Err(NotSent::Gone));
}

#[test]
fn the_line_carries_a_count_and_nothing_else() {
    assert_eq!(line(1), "1 room message waiting: run aloft room read");
    assert_eq!(line(2), "2 room messages waiting: run aloft room read");
}

#[derive(Debug, Clone)]
enum Op {
    Send(u32),
    /// Confirms this many of the oldest.
    Read(u32, usize),
    /// The gate types the member's line, if one waits.
    Type(u32),
    Drop(u32),
    Pause,
    Resume,
    Auto(u32, bool),
    Now(u32),
    Enter,
    Leave(u32),
    Join(u32),
    Restart,
}

fn op() -> impl Strategy<Value = Op> {
    let t = 1..4u32;
    prop_oneof![
        6 => t.clone().prop_map(Op::Send),
        3 => (t.clone(), 1..4usize).prop_map(|(t, n)| Op::Read(t, n)),
        5 => t.clone().prop_map(Op::Type),
        1 => t.clone().prop_map(Op::Drop),
        1 => Just(Op::Pause),
        2 => Just(Op::Resume),
        2 => (t.clone(), any::<bool>()).prop_map(|(t, on)| Op::Auto(t, on)),
        2 => t.clone().prop_map(Op::Now),
        1 => Just(Op::Enter),
        1 => t.clone().prop_map(Op::Leave),
        2 => t.prop_map(Op::Join),
        1 => Just(Op::Restart),
    ]
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(2000))]

    /// The book against a model that keeps, on its own, what each member has not read and what waits in the gate.
    #[test]
    fn delivery_property(ops in proptest::collection::vec(op(), 1..80), limit in 1..6u32) {
        let mut b = Book::default();
        let mut unread: BTreeMap<u32, Vec<u64>> = BTreeMap::new();
        let mut gate: BTreeMap<u32, usize> = BTreeMap::new();
        let mut asked: BTreeMap<u32, bool> = BTreeMap::new();
        let (mut seq, mut run) = (0u64, 0u32);
        for op in ops {
            let mut does = Vec::new();
            match op {
                Op::Send(t) => {
                    seq += 1;
                    match b.send(TerminalId(t), seq) {
                        Ok(d) => { unread.get_mut(&t).expect("a member").push(seq); does = d }
                        Err(NotSent::Gone) => prop_assert!(!unread.contains_key(&t)),
                        Err(NotSent::Full) => prop_assert_eq!(unread[&t].len(), MAX_UNREAD),
                    }
                }
                Op::Read(t, n) => {
                    let seqs: Vec<u64> = unread.get(&t).map(|u| u.iter().take(n).copied().collect()).unwrap_or_default();
                    does = b.read(TerminalId(t), &seqs);
                    if let Some(u) = unread.get_mut(&t) { u.retain(|s| !seqs.contains(s)) }
                }
                Op::Type(t) => if gate.remove(&t).is_some() {
                    run += 1;
                    asked.insert(t, false);
                    does = b.typed(TerminalId(t), Some(limit));
                    prop_assert!(run < limit || b.paused().is_some(), "{} lines without the person", run);
                },
                Op::Drop(t) => if gate.remove(&t).is_some() { b.dropped(TerminalId(t)) },
                Op::Pause => { does = b.pause(Paused::Person); prop_assert_eq!(b.paused(), Some(Paused::Person)) }
                Op::Resume => { run = 0; does = b.resume(); prop_assert_eq!(b.paused(), None) }
                Op::Auto(t, on) => { asked.insert(t, false); does = b.set_auto(TerminalId(t), on) }
                Op::Now(t) => if b.paused().is_none() { run = 0; asked.insert(t, true); does = b.deliver_now(TerminalId(t)) },
                Op::Enter => { run = 0; b.person_acted() }
                Op::Leave(t) => { does = b.leave(TerminalId(t)); unread.remove(&t); asked.remove(&t); }
                Op::Join(t) => if b.join(TerminalId(t), Member::new(format!("m{t}"), false)) { unread.insert(t, vec![]); },
                Op::Restart => {
                    let kept: Vec<_> = b.members().iter().map(|(t, m)| (*t, m.clone(), m.unread().to_vec())).collect();
                    b = Book::restored(kept);
                    (gate, run) = (BTreeMap::new(), 0);
                    asked.clear();
                }
            }
            for d in does {
                match d {
                    Do::Tell { terminal, unread } => { gate.insert(terminal.0, unread); }
                    Do::Withdraw { terminal } => prop_assert!(gate.remove(&terminal.0).is_some(), "nothing to withdraw"),
                }
            }
            // No message is lost, doubled or moved.
            let kept: BTreeMap<u32, Vec<u64>> = b.members().iter().map(|(t, m)| (t.0, m.unread().to_vec())).collect();
            prop_assert_eq!(&kept, &unread);
            // What waits in the gate is right, and says the right count.
            for (t, count) in &gate {
                let m = b.members().get(&TerminalId(*t));
                prop_assert!(b.paused().is_none(), "a line waits in a paused room");
                prop_assert_eq!(m.map(|m| m.unread().len()), Some(*count));
                prop_assert!(*count > 0);
                prop_assert!(m.unwrap().auto || asked.get(t) == Some(&true), "told with automatic delivery off");
            }
            // Nobody is forgotten: in a running room an automatic member with unread messages has a line, or had one.
            if b.paused().is_none() {
                for (t, m) in b.members() {
                    prop_assert!(m.unread().is_empty() || !m.auto || gate.contains_key(&t.0) || m.told());
                }
            }
        }
    }
}
