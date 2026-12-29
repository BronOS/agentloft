use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};

use agentloft_protocol::{
    AgentStatus, AgentsOutcomeData, DropReason, PlacementId, QueuedFrom, RoomInfo, RoomMember, SendOutcomeData,
};

use super::*;
use crate::agents::gate::{AgentLine, GatePorts, Line};
use crate::agents::{Busy, Effective, GateView};
use crate::plugins::ports::HostKey;
use crate::ports::{DomainError, RoomSeat, SystemClock};
use crate::rooms::book::{Book, Member};
use crate::router::ConnectionId;

const LEAD: TerminalId = TerminalId(1);
const TESTER: TerminalId = TerminalId(2);
const ROOM: RoomId = RoomId(1);

/// A room in memory: only the book.
struct Memory(Mutex<Book>);

impl Rooms for Memory {
    fn seat(&self, terminal: TerminalId) -> Option<RoomSeat> {
        let b = self.0.lock().unwrap();
        let m = b.members().get(&terminal)?;
        Some(RoomSeat { room: ROOM, name: m.name.clone(), coordinator: m.coordinator })
    }
    fn room(&self, id: RoomId) -> Option<RoomInfo> {
        let b = self.0.lock().unwrap();
        let member = |(t, m): (&TerminalId, &Member)| RoomMember {
            terminal: *t,
            name: m.name.clone(),
            coordinator: m.coordinator,
            unread: m.unread().len() as u32,
            auto: m.auto,
            opened: m.opened,
            wait: None,
        };
        Some(RoomInfo {
            id,
            project: ProjectId("p".into()),
            title: "T".into(),
            plugin: PluginId("a".into()),
            paused: None,
            ended: false,
            members: b.members().iter().map(member).collect(),
            last: 0,
            docs: 0,
        })
    }
    fn line_waits(&self, terminal: TerminalId) -> Option<usize> {
        self.0.lock().unwrap().members().get(&terminal).filter(|m| m.waits()).map(|m| m.unread().len())
    }
    fn change_room(&self, _: RoomId, change: RoomChange) -> Result<Vec<Do>, DomainError> {
        let mut b = self.0.lock().unwrap();
        Ok(match change {
            RoomChange::Typed { terminal, .. } => b.typed(terminal, None),
            RoomChange::Dropped { terminal } => {
                b.dropped(terminal);
                Vec::new()
            }
            RoomChange::Read { terminal, seqs } => {
                b.read(terminal, &seqs.into_iter().map(u64::from).collect::<Vec<_>>())
            }
            RoomChange::End => {
                let all: Vec<_> = b.members().keys().copied().collect();
                all.into_iter().flat_map(|t| b.leave(t)).collect()
            }
            other => panic!("not in this test: {other:?}"),
        })
    }
    fn leave_room(
        &self,
        terminal: TerminalId,
        _: Option<&str>,
        _: Option<TerminalId>,
        _: i64,
    ) -> Result<Vec<Do>, DomainError> {
        Ok(self.0.lock().unwrap().leave(terminal))
    }
}

#[derive(Default)]
struct Screen {
    writes: Mutex<Vec<String>>,
    draft: AtomicBool,
}

impl Line for Screen {
    fn deliver(
        &self,
        writes: &[Vec<u8>],
        _: crate::terminal::AfterOutput,
        ok: &mut dyn FnMut(&GateView) -> bool,
    ) -> Result<(), Busy> {
        if !ok(&self.view()) {
            return Err(Busy);
        }
        self.writes.lock().unwrap().push(String::from_utf8(writes.concat()).unwrap());
        Ok(())
    }
    fn view(&self) -> GateView {
        GateView { bracketed_paste: true, draft: self.draft.load(Ordering::SeqCst), submit: None, cleared: None }
    }
    fn draft_changed(&self) -> Arc<tokio::sync::Notify> {
        Arc::default()
    }
    fn answering(&self, _: bool) {}
}

/// The gate's ports, its room calls given back to the desk as the daemon's are.
#[derive(Default)]
struct Ports {
    agents: Mutex<HashMap<TerminalId, (u32, Arc<Screen>)>>,
    desk: std::sync::OnceLock<std::sync::Weak<Desk>>,
}

impl Ports {
    fn desk(&self) -> Arc<Desk> {
        self.desk.get().unwrap().upgrade().unwrap()
    }
}

impl GatePorts for Ports {
    fn agent(&self, id: TerminalId) -> Option<AgentLine> {
        let (run, line) = self.agents.lock().unwrap().get(&id).cloned()?;
        Some(AgentLine { project: ProjectId("p".into()), run, refuses: Vec::new(), line })
    }
    fn room_line(&self, id: TerminalId, typed: bool) {
        if typed { self.desk().typed(id, &|_| None) } else { self.desk().dropped(id) }
    }
    fn room_sync(&self, id: TerminalId) {
        self.desk().sync(id);
    }
    fn delivered(&self, _: TerminalId, _: u32) {}
    fn not_started(&self, _: TerminalId, _: u32) {}
    fn touch(&self, _: TerminalId) {}
    fn to_plugin(&self, _: &HostKey, _: SendOutcomeData) {
        panic!("a room's line tells no plugin");
    }
    fn to_person(&self, _: ConnectionId, _: AgentsOutcomeData) {
        panic!("a room's line tells no person");
    }
    fn view_of(&self, _: PlacementId) -> Option<(HostKey, String)> {
        None
    }
    fn plugin_name(&self, p: &PluginId) -> String {
        p.0.clone()
    }
    fn spawn(&self, _: futures_util::future::BoxFuture<'static, ()>) {}
    fn may_send(&self, _: &HostKey, _: &ProjectId) -> bool {
        true
    }
    fn now(&self) -> Instant {
        Instant::now()
    }
}

struct Rig {
    desk: Arc<Desk>,
    gate: Arc<Gate>,
    ports: Arc<Ports>,
    rooms: Arc<Memory>,
}

fn rig() -> Rig {
    let mut book = Book::default();
    book.join(LEAD, Member::new("lead".into(), true));
    book.join(TESTER, Member::new("tester".into(), false));
    let (rooms, ports) = (Arc::new(Memory(Mutex::new(book))), Arc::new(Ports::default()));
    let gate = Arc::new(Gate::with(ports.clone()));
    let desk = Arc::new(Desk::new(rooms.clone(), gate.clone(), Arc::new(SystemClock)));
    ports.desk.set(Arc::downgrade(&desk)).unwrap();
    Rig { desk, gate, ports, rooms }
}

impl Rig {
    fn starts(&self, t: TerminalId, run: u32) -> Arc<Screen> {
        let screen = Arc::new(Screen::default());
        self.ports.agents.lock().unwrap().insert(t, (run, screen.clone()));
        screen
    }
    fn says(&self, t: TerminalId, run: u32, status: AgentStatus) {
        self.gate.report(t, run, Effective { status, adapter_report: true });
    }
    fn send(&self, to: TerminalId, seq: u64) {
        let does = self.rooms.0.lock().unwrap().send(to, seq).unwrap();
        self.desk.act(does);
    }
    fn previews(&self, t: TerminalId) -> Vec<String> {
        self.gate.queue(t).into_iter().map(|q| q.preview).collect()
    }
}

fn typed(screen: &Screen) -> Vec<String> {
    screen.writes.lock().unwrap().iter().map(|w| w.replace("\x1b[200~", "").replace("\x1b[201~\r", "")).collect()
}

#[test]
fn a_busy_agent_is_told_once_when_its_turn_ends_with_the_latest_count() {
    let r = rig();
    let screen = r.starts(TESTER, 1);
    r.says(TESTER, 1, AgentStatus::Busy);
    r.send(TESTER, 1);
    r.send(TESTER, 2);
    assert_eq!(r.previews(TESTER), ["2 room messages waiting: run aloft room read"]);
    assert_eq!(r.gate.queue(TESTER)[0].from, QueuedFrom::Room);
    r.says(TESTER, 1, AgentStatus::Waiting);
    assert_eq!(typed(&screen), ["2 room messages waiting: run aloft room read"]);
    // Told, and silent: its next turn's end says nothing; a new message does.
    r.says(TESTER, 1, AgentStatus::Busy);
    r.says(TESTER, 1, AgentStatus::Waiting);
    assert_eq!(typed(&screen).len(), 1);
    r.send(TESTER, 3);
    assert_eq!(typed(&screen).last().unwrap(), "3 room messages waiting: run aloft room read");
}

#[test]
fn a_line_read_first_or_held_by_a_draft_is_taken_back_unsaid() {
    let r = rig();
    let screen = r.starts(TESTER, 1);
    screen.draft.store(true, Ordering::SeqCst);
    r.says(TESTER, 1, AgentStatus::Waiting);
    r.send(TESTER, 1);
    assert_eq!(r.previews(TESTER), ["1 room message waiting: run aloft room read"]);
    let does = r.rooms.change_room(ROOM, RoomChange::Read { terminal: TESTER, seqs: vec![1] }).unwrap();
    r.desk.act(does);
    screen.draft.store(false, Ordering::SeqCst);
    r.gate.try_deliver(TESTER);
    assert!(r.previews(TESTER).is_empty() && typed(&screen).is_empty());
}

#[test]
fn an_agent_not_running_is_told_when_it_runs_and_one_cleared_waits_for_news() {
    let r = rig();
    r.send(TESTER, 1);
    assert!(r.previews(TESTER).is_empty(), "no agent there");
    r.starts(TESTER, 1);
    r.says(TESTER, 1, AgentStatus::Busy);
    assert_eq!(r.previews(TESTER).len(), 1);
    // Its program ends before it is told, and runs again.
    r.ports.agents.lock().unwrap().clear();
    r.gate.drop_all(TESTER, DropReason::Closed);
    let screen = r.starts(TESTER, 2);
    r.says(TESTER, 2, AgentStatus::Busy);
    assert_eq!(r.previews(TESTER).len(), 1);
    // The person clears the queue: nothing until the next message.
    r.gate.drop_all(TESTER, DropReason::Cleared);
    r.says(TESTER, 2, AgentStatus::Waiting);
    r.desk.sync(TESTER);
    assert!(typed(&screen).is_empty());
    r.send(TESTER, 2);
    assert_eq!(typed(&screen), ["2 room messages waiting: run aloft room read"]);
}

#[test]
fn changes_that_reach_the_gate_out_of_order_leave_it_right() {
    let r = rig();
    r.starts(TESTER, 1);
    r.says(TESTER, 1, AgentStatus::Busy);
    let (first, read, second) = {
        let mut b = r.rooms.0.lock().unwrap();
        (b.send(TESTER, 1).unwrap(), b.read(TESTER, &[1]), b.send(TESTER, 2).unwrap())
    };
    r.desk.act(second);
    r.desk.act(first);
    r.desk.act(read);
    assert_eq!(r.previews(TESTER), ["1 room message waiting: run aloft room read"]);
}

#[test]
fn a_member_is_told_once_that_its_room_ended_when_its_turn_ends() {
    let r = rig();
    let (lead, tester) = (r.starts(LEAD, 1), r.starts(TESTER, 1));
    r.says(LEAD, 1, AgentStatus::Busy);
    r.says(TESTER, 1, AgentStatus::Waiting);
    r.send(LEAD, 1);
    // The tester's tab closes with the room.
    r.desk.end(ROOM, &[TESTER]).unwrap();
    assert_eq!(r.previews(LEAD), [ENDED], "in place of the line about messages it cannot read any more");
    r.says(LEAD, 1, AgentStatus::Waiting);
    r.says(LEAD, 1, AgentStatus::Busy);
    r.says(LEAD, 1, AgentStatus::Waiting);
    r.desk.sync(LEAD);
    assert_eq!(typed(&lead), [ENDED]);
    assert!(typed(&tester).is_empty());
}

#[test]
fn a_member_taken_out_is_told_so_and_one_with_delivery_off_is_not() {
    let r = rig();
    let (lead, tester) = (r.starts(LEAD, 1), r.starts(TESTER, 1));
    r.says(LEAD, 1, AgentStatus::Waiting);
    r.says(TESTER, 1, AgentStatus::Waiting);
    r.desk.remove(ROOM, TESTER).unwrap();
    assert_eq!(typed(&tester), [REMOVED]);
    let does = r.rooms.0.lock().unwrap().set_auto(LEAD, false);
    r.desk.act(does);
    r.desk.end(ROOM, &[]).unwrap();
    assert!(typed(&lead).is_empty() && r.previews(LEAD).is_empty());
}

#[test]
fn a_last_line_is_dropped_by_the_person_or_by_a_new_room() {
    let r = rig();
    let (lead, tester) = (r.starts(LEAD, 1), r.starts(TESTER, 1));
    r.says(LEAD, 1, AgentStatus::Busy);
    r.says(TESTER, 1, AgentStatus::Busy);
    r.desk.end(ROOM, &[]).unwrap();
    r.gate.drop_all(LEAD, DropReason::Cleared);
    r.rooms.0.lock().unwrap().join(TESTER, Member::new("tester".into(), false));
    r.desk.sync(TESTER);
    for t in [LEAD, TESTER] {
        r.says(t, 1, AgentStatus::Waiting);
        r.desk.sync(t);
    }
    assert!(typed(&lead).is_empty() && typed(&tester).is_empty());
}

#[test]
fn an_invite_works_once_until_it_is_old_and_comes_back_when_its_join_fails() {
    let r = rig();
    let now = Instant::now();
    let invite = Invite { room: ROOM, name: "x".into(), coordinator: false };
    let text = r.desk.invite(invite.clone(), now).unwrap();
    assert_eq!(r.desk.take_invite("nope", now), None);
    assert_eq!(r.desk.take_invite(&text, now + INVITE_FOR), None);
    let later = now + INVITE_FOR / 2;
    assert_eq!(r.desk.take_invite(&text, later), Some((now, invite.clone())));
    assert_eq!(r.desk.take_invite(&text, later), None, "taken");
    r.desk.give_back(&text, now, invite.clone());
    assert_eq!(r.desk.take_invite(&text, now + INVITE_FOR), None, "as old as it was");
    assert_eq!(r.desk.take_invite(&text, later), Some((now, invite)));
}

#[test]
fn a_member_and_a_room_send_so_often_a_minute() {
    let r = rig();
    let now = Instant::now();
    let many = |who, n: usize| (0..n).filter(|_| r.desk.may_send(ROOM, who, now)).count();
    assert_eq!(many(Some(LEAD), 30), MEMBER_SENDS);
    assert_eq!(many(Some(TESTER), 30), MEMBER_SENDS);
    assert_eq!(many(None, 30), ROOM_SENDS - 2 * MEMBER_SENDS);
    assert!(r.desk.may_send(RoomId(2), Some(LEAD), now));
    assert!(r.desk.may_send(ROOM, Some(LEAD), now + MINUTE));
}
