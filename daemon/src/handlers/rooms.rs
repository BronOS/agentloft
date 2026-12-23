//! `room.*`: the person's say over rooms, and an agent's own room. An agent's calls take the room and the member from
//! the caller's terminal, never from what it sends.

use std::time::Instant;

use agentloft_protocol::{
    Empty, RoomAuto, RoomConfirm, RoomDelete, RoomDeliver, RoomDocResult, RoomDocText, RoomDocs, RoomDocsResult,
    RoomEnd, RoomGet, RoomHide, RoomId, RoomJoin, RoomLeave, RoomMessages, RoomMessagesResult, RoomMyDocs, RoomParty,
    RoomPauseNow, RoomPut, RoomRead, RoomReadResult, RoomRemove, RoomResume, RoomSend, RoomSendResult, RoomShow,
    RoomStatus, RoomStatusMember, RoomStatusResult, TerminalId,
};

use crate::access::Identity;
use crate::ports::{DomainError, RoomChange, RoomSeat};
use crate::rooms::fence::{self, From, Message};
use crate::rooms::names;
use crate::router::{Caller, HandlerError, Router};
use crate::state::State;

/// The most characters of a message.
pub const MAX_MESSAGE: usize = 20_000;
/// The most one read prints (its first message always whole): an agent's CLI cuts a command's output not far past it,
/// and a message cut there would be lost once confirmed.
const READ_CHARS: usize = 24_000;

type Answer<T> = Result<T, HandlerError>;

pub fn register(r: &mut Router<State>) {
    r.add::<RoomMessages>(|s, _, p| {
        let (messages, more) = s.rooms.room_messages(p.room, p.after, p.before)?;
        Ok(RoomMessagesResult { messages, more })
    });
    r.add::<RoomDocs>(|s, _, p| Ok(RoomDocsResult { docs: s.rooms.room_docs(p.room)? }));
    r.add::<RoomDocText>(|s, _, p| Ok(RoomDocResult { text: s.rooms.room_doc(p.room, &p.path).map_err(no_doc)? }));
    r.add::<RoomPauseNow>(|s, _, p| change(s, p.room, RoomChange::Pause));
    r.add::<RoomResume>(|s, _, p| change(s, p.room, RoomChange::Resume));
    r.add::<RoomDeliver>(|s, _, p| change(s, p.room, RoomChange::Deliver { terminal: p.terminal }));
    r.add::<RoomAuto>(|s, _, p| change(s, p.room, RoomChange::Auto { terminal: p.terminal, on: p.on }));
    r.add::<RoomRemove>(|s, _, p| {
        if s.rooms.seat(p.terminal).is_none_or(|seat| seat.room != p.room) {
            return Err(HandlerError::bad_params("that tab is not in this room"));
        }
        let does = s.rooms.leave_room(p.terminal, Some("the person removed it"), s.desk.now())?;
        s.desk.act(does);
        Ok(Empty {})
    });
    r.add::<RoomEnd>(|s, _, p| change(s, p.room, RoomChange::End));
    r.add::<RoomDelete>(|s, _, p| {
        s.rooms.delete_room(p.room)?;
        Ok(Empty {})
    });
    r.add::<RoomShow>(|s, c, p| {
        let by = super::overlay::opener(&c.identity, c.connection);
        s.rooms.place_room(p.room, p.place, by).map_err(super::browser::layout_refused)?;
        Ok(Empty {})
    });
    r.add::<RoomHide>(|s, _, p| {
        s.rooms.hide_room(p.room).map_err(super::browser::layout_refused)?;
        Ok(Empty {})
    });

    r.add::<RoomStatus>(|s, caller, _| status(s, &seat(s, caller)?.1));
    r.add::<RoomJoin>(|s, caller, p| join(s, terminal(caller)?, p.invite.trim()));
    r.add::<RoomLeave>(|s, caller, _| {
        let (terminal, _) = seat(s, caller)?;
        let does = s.rooms.leave_room(terminal, Some("it left the room"), s.desk.now())?;
        s.desk.act(does);
        Ok(Empty {})
    });
    r.add::<RoomSend>(|s, caller, p| {
        let (terminal, me) = seat(s, caller)?;
        send(s, me.room, RoomParty::Member { name: me.name }, Some(terminal), &p.to, &p.text)
    });
    r.add::<RoomRead>(|s, caller, _| {
        let (terminal, me) = seat(s, caller)?;
        read(s, terminal, me.room)
    });
    r.add::<RoomConfirm>(|s, caller, p| {
        let (terminal, me) = seat(s, caller)?;
        change(s, me.room, RoomChange::Read { terminal, seqs: p.seqs })
    });
    r.add::<RoomMyDocs>(|s, caller, _| {
        let (_, me) = seat(s, caller)?;
        let mut docs = s.rooms.room_docs(me.room)?;
        docs.retain(|d| names::area(&d.path).is_some_and(|a| names::may_read(&me.name, me.coordinator, &a)));
        Ok(RoomDocsResult { docs })
    });
    r.add::<RoomGet>(|s, caller, p| {
        let (_, me) = seat(s, caller)?;
        // One it may not read answers as one that is not there: it learns nothing about others' areas.
        let mine = names::area(&p.path).is_some_and(|a| names::may_read(&me.name, me.coordinator, &a));
        let text = if mine { s.rooms.room_doc(me.room, &p.path) } else { Err(DomainError::NotFound) };
        Ok(RoomDocResult { text: text.map_err(no_doc)? })
    });
    r.add::<RoomPut>(|s, caller, p| {
        let (_, me) = seat(s, caller)?;
        if names::area(&p.path).is_some_and(|a| !names::may_write(&me.name, me.coordinator, &a)) {
            let who = if me.coordinator { "shared/ and members/<you>/" } else { "members/<you>/" };
            return Err(HandlerError::bad_params(format!("you write only under {}", who.replace("<you>", &me.name))));
        }
        s.rooms.put_room_doc(me.room, &p.path, &p.text, p.append)?;
        Ok(Empty {})
    });
}

/// Ends a room when its plugin is turned off in the room's project, or removed.
pub async fn follow_plugins(state: std::sync::Weak<State>) {
    let Some(mut changes) = state.upgrade().map(|s| s.plugins.registry.changes()) else { return };
    while changes.changed().await.is_ok() {
        let Some(s) = state.upgrade() else { return };
        let on = |plugin: &agentloft_protocol::PluginId, project: &agentloft_protocol::ProjectId| {
            s.plugins.registry.record(plugin).is_some_and(|r| r.on.contains(project))
        };
        s.desk.end_unless(&on);
    }
}

fn change(s: &State, room: RoomId, change: RoomChange) -> Answer<Empty> {
    let does = s.rooms.change_room(room, change)?;
    s.desk.act(does);
    Ok(Empty {})
}

fn no_doc(e: DomainError) -> HandlerError {
    match e {
        DomainError::NotFound => HandlerError::bad_params("the room has no such document"),
        e => e.into(),
    }
}

fn terminal(caller: &Caller) -> Answer<TerminalId> {
    match &caller.identity {
        Identity::Agent { terminal } => Ok(*terminal),
        _ => Err(HandlerError::bad_params("only an agent in a tab uses a room")),
    }
}

/// The caller's terminal and where it sits.
fn seat(s: &State, caller: &Caller) -> Answer<(TerminalId, RoomSeat)> {
    let t = terminal(caller)?;
    let seat = s.rooms.seat(t).ok_or_else(|| HandlerError::bad_params("this tab is not in a room"))?;
    Ok((t, seat))
}

fn status(s: &State, me: &RoomSeat) -> Answer<RoomStatusResult> {
    let room = s.rooms.room(me.room).ok_or(DomainError::NotFound)?;
    let member = |m: agentloft_protocol::RoomMember| RoomStatusMember {
        name: m.name,
        coordinator: m.coordinator,
        unread: m.unread,
    };
    Ok(RoomStatusResult {
        title: room.title,
        you: me.name.clone(),
        paused: room.paused.is_some(),
        members: room.members.into_iter().map(member).collect(),
    })
}

fn join(s: &State, terminal: TerminalId, text: &str) -> Answer<RoomStatusResult> {
    let now = Instant::now();
    let gone = || HandlerError::bad_params("this invite does not work: it was used, or it is older than ten minutes");
    let invite = s.desk.invited(text, now).ok_or_else(gone)?;
    seat_agent(s, invite.room, terminal, &invite.name, invite.coordinator)?;
    // Only a join that worked spends it. A second tab with the same invite is refused: its name is taken.
    s.desk.spend(text);
    let me = s.rooms.seat(terminal).ok_or(DomainError::NotFound)?;
    status(s, &me)
}

/// Seats an agent's tab in a room.
pub(crate) fn seat_agent(s: &State, room: RoomId, terminal: TerminalId, name: &str, coordinator: bool) -> Answer<()> {
    // Its line goes into an agent's prompt: another program has none.
    if s.records.claim(terminal).is_none() {
        return Err(HandlerError::bad_params("only an agent's tab can be in a room"));
    }
    Ok(s.rooms.join_room(room, terminal, name, coordinator)?)
}

/// A message into a room, from a member's terminal or from its plugin (none).
pub(crate) fn send(
    s: &State,
    room: RoomId,
    from: RoomParty,
    member: Option<TerminalId>,
    to: &str,
    text: &str,
) -> Answer<RoomSendResult> {
    if text.trim().is_empty() {
        return Err(HandlerError::bad_params("the message is empty"));
    }
    if text.chars().count() > MAX_MESSAGE {
        let why = "a message is at most 20,000 characters: put a longer text in a document and send its path";
        return Err(HandlerError::bad_params(why));
    }
    if !s.desk.may_send(room, member, Instant::now()) {
        return Err(HandlerError::bad_params("too many messages in a minute: wait, then send again"));
    }
    let to = (to != "all").then_some(to);
    let done = s.rooms.send_room_message(room, from, to, text, s.desk.now())?;
    s.desk.act(done.does);
    Ok(RoomSendResult { to: done.sent })
}

fn read(s: &State, terminal: TerminalId, room: RoomId) -> Answer<RoomReadResult> {
    let title = s.rooms.room(room).ok_or(DomainError::NotFound)?.title;
    let all = s.rooms.unread_messages(terminal)?;
    let nonce = crate::auth::Secret::mint().map_err(|_| HandlerError::failed("no random numbers"))?;
    let nonce = &nonce.text()[..8];
    let (mut text, mut seqs) = (String::new(), Vec::new());
    for m in &all {
        let from = match &m.from {
            RoomParty::Member { name } => From::Member(name.clone()),
            RoomParty::Plugin => From::Plugin,
            RoomParty::System | RoomParty::All => From::System,
        };
        let one = fence::print(&title, nonce, &[Message { from: &from, text: &m.text }]);
        if !seqs.is_empty() && text.len() + one.len() > READ_CHARS {
            break;
        }
        text.push_str(&one);
        seqs.push(m.seq);
    }
    let left = (all.len() - seqs.len()) as u32;
    Ok(RoomReadResult { text, seqs, left })
}
