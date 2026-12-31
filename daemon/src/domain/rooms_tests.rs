use std::sync::Arc;

use agentloft_protocol::{Launch, Leaf};

use super::*;
use crate::access::Identity;
use crate::ports::{At, Layouts as _, NewTerminal, Projects as _, Records as _};

struct World {
    data: tempfile::TempDir,
    _work: tempfile::TempDir,
    d: SqlDomains,
    p: ProjectId,
}

fn world() -> World {
    let (data, work) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
    let d = SqlDomains::open(data.path(), Arc::new(crate::ports::SystemClock)).unwrap();
    let p = d.add(work.path().to_path_buf()).unwrap().id;
    World { data, _work: work, d, p }
}

impl World {
    fn tab(&self) -> TerminalId {
        let new = NewTerminal {
            project: self.p.clone(),
            launch: Launch::Shell,
            title: None,
            frame_title: None,
            by: Identity::LocalShell,
            at: At::Main(MoveTo::Tab { before: None }),
            entry: None,
            agent: None,
            cwd: None,
            file: None,
            install: None,
        };
        match self.d.create_terminal(new).unwrap() {
            crate::ports::Created::New(r) => {
                self.d.opened(r.id);
                r.id
            }
            crate::ports::Created::Running(_) => panic!("a new tab"),
        }
    }

    fn room(&self) -> RoomId {
        self.d.make_room(&self.p, &PluginId("test.rooms".into()), "Retries").unwrap()
    }

    fn restart(self) -> World {
        let World { data, _work, d, p } = self;
        drop(d);
        let d = SqlDomains::open(data.path(), Arc::new(crate::ports::SystemClock)).unwrap();
        World { data, _work, d, p }
    }

    fn say(&self, id: RoomId, from: &str, to: Option<&str>, text: &str) -> RoomDone {
        self.d.send_room_message(id, RoomParty::Member { name: from.into() }, to, text, 1).unwrap()
    }
}

/// A room with a coordinator and two members.
fn three(w: &World) -> (RoomId, [TerminalId; 3]) {
    let id = w.room();
    let t = [w.tab(), w.tab(), w.tab()];
    for (t, (name, lead)) in t.iter().zip([("lead", true), ("tester", false), ("reviewer", false)]) {
        w.d.join_room(id, *t, Member::new(name.into(), lead)).unwrap();
    }
    (id, t)
}

fn invalid<T: std::fmt::Debug>(r: Result<T, DomainError>) {
    assert!(matches!(r, Err(DomainError::Invalid(_))), "{r:?}");
}

/// Whose tab may close with the room: kept over a restart, and nobody's in a store from before it was kept.
#[test]
fn a_member_opened_for_its_room_is_known_as_one_after_a_restart() {
    let w = world();
    let (id, [lead, ..]) = three(&w);
    let new = w.tab();
    let mut member = Member::new("opened".into(), false);
    member.opened = true;
    w.d.join_room(id, new, member).unwrap();
    let w = w.restart();
    let opened: Vec<_> = w.d.room(id).unwrap().members.into_iter().filter(|m| m.opened).map(|m| m.terminal).collect();
    assert_eq!(opened, [new], "not {lead:?}, which joined by an invite");
}

#[test]
fn what_nobody_read_survives_a_restart_and_the_room_is_paused() {
    let w = world();
    let (id, [lead, tester, reviewer]) = three(&w);
    w.say(id, "lead", None, "to all");
    w.say(id, "reviewer", Some("tester"), "to one");
    w.d.change_room(id, RoomChange::Read { terminal: tester, seqs: vec![1] }).unwrap();
    w.d.change_room(id, RoomChange::Auto { terminal: reviewer, on: false }).unwrap();
    w.d.put_room_doc(id, "shared/plan.md", "one", false).unwrap();

    let w = w.restart();
    let r = w.d.room(id).unwrap();
    assert_eq!((r.paused, r.ended, r.last), (Some(RoomPause::Restart), false, 2));
    let unread: Vec<_> = r.members.iter().map(|m| (m.name.as_str(), m.unread, m.auto)).collect();
    assert_eq!(unread, [("lead", 0, true), ("tester", 1, true), ("reviewer", 1, false)]);
    let texts = |t| w.d.unread_messages(t).unwrap().into_iter().map(|m| m.text).collect::<Vec<_>>();
    assert_eq!((texts(lead).len(), texts(tester), texts(reviewer)), (0, vec!["to one".into()], vec!["to all".into()]));
    assert_eq!(w.d.room_doc(id, "shared/plan.md").unwrap(), "one");
    // The next room takes no id of an earlier one, and the pane is still where it was.
    assert!(w.d.layout(&w.p).unwrap().1.right.iter().any(|d| d.leaf() == Leaf::Room { room: id }));
    assert_eq!(w.d.line_waits(tester), None);
    let does = w.d.change_room(id, RoomChange::Resume).unwrap();
    assert_eq!(does, vec![Do::Tell { terminal: tester, unread: 1 }], "the reviewer's delivery is off");
    assert_eq!(w.d.line_waits(tester), Some(1));
}

#[test]
fn a_coordinator_is_not_told_of_its_own_act() {
    let w = world();
    let (id, [lead, tester, _]) = three(&w);
    assert_eq!(w.d.leave_room(tester, Some("removed"), Some(lead), 5).unwrap(), vec![]);
    assert!(w.d.unread_messages(lead).unwrap().is_empty());
    assert_eq!(w.d.room_messages(id, None, None).unwrap().0.len(), 1, "the log has it");
}

#[test]
fn a_member_whose_tab_went_is_told_to_the_coordinators_and_the_last_one_out_ends_the_room() {
    let w = world();
    let (id, [lead, tester, reviewer]) = three(&w);
    let does = w.d.leave_room(tester, Some("its tab closed"), None, 5).unwrap();
    assert_eq!(does, vec![Do::Tell { terminal: lead, unread: 1 }]);
    let told = w.d.unread_messages(lead).unwrap();
    assert_eq!((told[0].from.clone(), told[0].text.as_str()), (RoomParty::System, "tester left: its tab closed"));
    assert!(w.d.unread_messages(reviewer).unwrap().is_empty());
    invalid(w.d.send_room_message(id, RoomParty::Plugin, Some("tester"), "x", 1));
    w.d.leave_room(lead, None, None, 5).unwrap();
    assert!(!w.d.room(id).unwrap().ended);
    w.d.leave_room(reviewer, Some("x"), None, 5).unwrap();
    let r = w.d.room(id).unwrap();
    assert!(r.ended && r.members.is_empty() && r.paused.is_none());
    // It stays readable; nothing more is written there, until it is deleted with everything in it.
    assert_eq!(w.d.room_messages(id, None, None).unwrap().0.len(), 1);
    invalid(w.d.put_room_doc(id, "shared/a", "x", false));
    invalid(w.d.send_room_message(id, RoomParty::Plugin, None, "x", 1));
    w.d.delete_room(id).unwrap();
    assert!(w.d.room(id).is_none() && w.d.room_messages(id, None, None).unwrap().0.is_empty());
    assert!(w.d.layout(&w.p).unwrap().1.right.is_empty());
}

#[test]
fn a_tab_gone_with_the_daemon_leaves_at_the_next_start() {
    let w = world();
    let (id, [lead, tester, reviewer]) = three(&w);
    for t in [lead, tester] {
        w.d.remove_terminal(t).unwrap();
    }
    let w = w.restart();
    assert_eq!(w.d.room(id).unwrap().members.iter().map(|m| m.terminal).collect::<Vec<_>>(), [reviewer]);
    w.d.remove_terminal(reviewer).unwrap();
    let w = w.restart();
    assert!(w.d.room(id).unwrap().ended);
}

#[test]
fn one_room_an_agent_one_name_a_member_and_the_caps() {
    let w = world();
    let (id, [lead, ..]) = three(&w);
    let new = w.tab();
    invalid(w.d.join_room(id, new, Member::new("tester".into(), false)));
    invalid(w.d.join_room(id, new, Member::new("all".into(), false)));
    let other = w.room();
    invalid(w.d.join_room(other, lead, Member::new("lead".into(), true)));
    w.d.join_room(other, new, Member::new("lead".into(), true)).unwrap();
    invalid(w.d.send_room_message(other, RoomParty::Member { name: "lead".into() }, Some("lead"), "me", 1));
    invalid(w.d.send_room_message(other, RoomParty::Member { name: "lead".into() }, None, "nobody", 1));
    for _ in 2..MAX_OPEN {
        w.room();
    }
    invalid(w.d.make_room(&w.p, &PluginId("test.rooms".into()), "one more"));
    invalid(w.d.delete_room(id));
    assert_eq!(w.d.make_room(&ProjectId("nope".into()), &PluginId("a".into()), "x"), Err(DomainError::NotFound));

    for i in 0..crate::rooms::book::MAX_UNREAD {
        assert_eq!(w.say(id, "lead", Some("tester"), &i.to_string()).sent[0].sent, RoomSent::Sent);
    }
    let before = w.d.room(id).unwrap().last;
    assert_eq!(w.say(id, "lead", Some("tester"), "full").sent[0].sent, RoomSent::Full);
    assert_eq!(w.d.room(id).unwrap().last, before, "a message for nobody is no message");
    let to_all: Vec<_> = w.say(id, "lead", None, "all").sent.into_iter().map(|s| (s.name, s.sent)).collect();
    assert_eq!(to_all, [("tester".into(), RoomSent::Full), ("reviewer".into(), RoomSent::Sent)]);
}

#[test]
fn messages_come_in_pages_from_either_end() {
    let w = world();
    let (id, [_, tester, _]) = three(&w);
    for i in 1..=250 {
        w.say(id, "lead", Some("tester"), &i.to_string());
        w.d.change_room(id, RoomChange::Read { terminal: tester, seqs: vec![i] }).unwrap();
    }
    let at = |after, before| {
        let (m, more) = w.d.room_messages(id, after, before).unwrap();
        (m.first().map(|m| m.seq), m.last().map(|m| m.seq), more)
    };
    assert_eq!(at(None, None), (Some(151), Some(250), true));
    assert_eq!(at(None, Some(51)), (Some(1), Some(50), false));
    assert_eq!(at(Some(200), None), (Some(201), Some(250), false));
    assert_eq!(at(Some(0), None), (Some(1), Some(100), true));
    assert_eq!(at(Some(250), None), (None, None, false));
}

#[test]
fn a_document_grows_by_appending_and_stops_at_its_size() {
    let w = world();
    let (id, _) = three(&w);
    w.d.put_room_doc(id, "members/tester/log.md", "a\n", true).unwrap();
    w.d.put_room_doc(id, "members/tester/log.md", "b\n", true).unwrap();
    assert_eq!(w.d.room_doc(id, "members/tester/log.md").unwrap(), "a\nb\n");
    w.d.put_room_doc(id, "members/tester/log.md", "é", false).unwrap();
    let docs = w.d.room_docs(id).unwrap();
    assert_eq!(docs, [RoomDoc { path: "members/tester/log.md".into(), bytes: 2 }]);
    let big = "x".repeat(MAX_DOC);
    w.d.put_room_doc(id, "shared/big", &big, false).unwrap();
    invalid(w.d.put_room_doc(id, "shared/big", "y", true));
    assert_eq!(w.d.room_doc(id, "shared/big").unwrap().len(), MAX_DOC, "a refused write changes nothing");
    invalid(w.d.put_room_doc(id, "elsewhere/a", "y", false));
    invalid(w.d.put_room_doc(id, "shared/esc", "\u{1b}[2J", false));
    for i in 1..MAX_DOCS / MAX_DOC - 1 {
        w.d.put_room_doc(id, &format!("shared/{i}"), &big, false).unwrap();
    }
    w.d.put_room_doc(id, "shared/last", &big[..MAX_DOC - 2], false).unwrap();
    invalid(w.d.put_room_doc(id, "shared/over", "z", false));
    assert_eq!(w.d.room_doc(id, "shared/over"), Err(DomainError::NotFound));
}

#[test]
fn a_room_goes_where_it_is_shown_and_closing_it_does_not_end_it() {
    let w = world();
    let id = w.room();
    let place = |w: &World| layout::place_of(&w.d.layout(&w.p).unwrap().1, id);
    assert_eq!(place(&w), Some(layout::Place::Panel));
    w.d.place_room(id, Some(PagePlace::Tab), Opener::Shell).unwrap();
    assert_eq!(place(&w), Some(layout::Place::Main));
    w.d.place_room(id, None, Opener::Shell).unwrap();
    assert_eq!(place(&w), Some(layout::Place::Main), "shown where it is");
    w.d.place_room(id, Some(PagePlace::Overlay), Opener::Shell).unwrap();
    assert_eq!(place(&w), Some(layout::Place::Overlay));
    w.d.hide_room(id).unwrap();
    assert_eq!(place(&w), None);
    assert!(!w.d.room(id).unwrap().ended);
    w.d.place_room(id, None, Opener::Shell).unwrap();
    assert_eq!(place(&w), Some(layout::Place::Panel));
}

#[test]
fn the_person_s_enter_since_the_last_line_starts_the_count_again() {
    use crate::ports::SettingsStore as _;
    let w = world();
    let (id, [_, tester, _]) = three(&w);
    invalid(w.d.set(agentloft_protocol::SettingChange::RoomPauseAfter(Some(0))));
    w.d.set(agentloft_protocol::SettingChange::RoomPauseAfter(Some(2))).unwrap();
    let typed = |person| w.d.change_room(id, RoomChange::Typed { terminal: tester, person }).unwrap();
    let first = Instant::now();
    typed(None);
    typed(Some(first));
    assert_eq!(w.d.room(id).unwrap().paused, None, "the Enter came between the two");
    // The same Enter counts once.
    typed(Some(first));
    assert_eq!(w.d.room(id).unwrap().paused, Some(RoomPause::Limit));
}
