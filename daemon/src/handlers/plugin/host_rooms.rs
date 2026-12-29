//! `host.rooms.*`: a plugin's backend makes rooms and works in its own. The grant rule already answers another
//! plugin's room as one that is not there; here a call an agent's act caused also stays in that agent's project.

use agentloft_protocol::{
    Capability, ErrorCode, HostAgentsOpenParams, HostRoomsCreate, HostRoomsCreateResult, HostRoomsDelete, HostRoomsDoc,
    HostRoomsDocs, HostRoomsEnd, HostRoomsInvite, HostRoomsInviteResult, HostRoomsList, HostRoomsListResult,
    HostRoomsLog, HostRoomsOpen, HostRoomsPutDoc, HostRoomsRemove, HostRoomsRemoveResult, HostRoomsSend, LayoutItem,
    MoveTo, RoomInfo, RoomMemberPlace, RoomParty, WireError,
};
use agentloft_protocol::{Empty, RoomDocResult, RoomDocsResult, RoomId, RoomMessagesResult};
use futures_util::FutureExt;

use super::files::host_of;
use super::host_agents::{agent_of, agent_reaches, reach, start_agent};
use crate::access::{Identity, Resolved, allows};
use crate::ports::{DomainError, LayoutChange};
use crate::rooms::book::{MAX_MEMBERS, Member};
use crate::rooms::desk::Invite;
use crate::rooms::names::{self, Area};
use crate::router::{HandlerError, Limit, Router};
use crate::state::State;

fn bad(why: impl Into<String>) -> HandlerError {
    HandlerError::bad_params(why)
}

/// The room, for a call that may reach its project.
fn own(
    s: &State,
    who: &Identity,
    cause: Option<&agentloft_protocol::CallFrom>,
    room: RoomId,
) -> Result<RoomInfo, HandlerError> {
    let key = host_of(who).map_err(HandlerError)?;
    let info = s.rooms.room(room).ok_or(DomainError::NotFound)?;
    match reach(s, who, &key, Some(info.project.clone()), cause).contains(&info.project) {
        true => Ok(info),
        false => Err(DomainError::NotFound.into()),
    }
}

/// Whether a new member could take this name now; asked before an agent is started for it.
fn may_seat(room: &RoomInfo, name: &str) -> Result<(), HandlerError> {
    if !names::member(name) {
        return Err(bad("a member's name is lowercase letters, digits and dashes, and not a reserved word"));
    }
    if room.ended {
        return Err(bad("that room has ended"));
    }
    if room.members.len() >= MAX_MEMBERS {
        return Err(bad("that room is full"));
    }
    if room.members.iter().any(|m| m.name == name) {
        return Err(bad("that room has a member of this name already"));
    }
    Ok(())
}

pub fn register(r: &mut Router<State>) {
    r.add::<HostRoomsCreate>(|s, caller, p| {
        let key = host_of(&caller.identity).map_err(HandlerError)?;
        let project = p.project.or_else(|| key.project.clone()).ok_or_else(|| bad("name a project"))?;
        let cause = caller.cause();
        if !reach(s, &caller.identity, &key, Some(project.clone()), cause.as_ref()).contains(&project) {
            return Err(HandlerError(WireError::new(ErrorCode::Refused, "the plugin is not on in that project")));
        }
        Ok(HostRoomsCreateResult { room: s.rooms.make_room(&project, &key.plugin, &p.title)? })
    });
    r.add::<HostRoomsList>(|s, caller, p| {
        let key = host_of(&caller.identity).map_err(HandlerError)?;
        let projects = reach(s, &caller.identity, &key, p.project, caller.cause().as_ref());
        let mut rooms = s.rooms.all_rooms();
        rooms.retain(|r| r.plugin == key.plugin && projects.contains(&r.project));
        Ok(HostRoomsListResult { rooms })
    });
    r.add_later::<HostRoomsOpen>(Limit::taking(crate::agents::start::START_CALL.as_secs()), |s, call, p| {
        let s = s.clone();
        async move {
            let room = own(&s, &call.identity, call.cause.as_ref(), p.room)?;
            // The room's right alone starts no agent.
            let may = s
                .model
                .grant(&call.identity)
                .is_some_and(|g| allows(&g, Capability::HostAgentsOpen, &Resolved::Project(room.project.clone())));
            if !may {
                return Err(HandlerError(WireError::new(ErrorCode::Refused, "opening agents needs agents.open")));
            }
            may_seat(&room, &p.name)?;
            // Its opener named no place: the person's setting has it, with the other members or in a tab of its own.
            let members: Vec<_> = room.members.iter().map(|m| m.terminal).collect();
            let how = s.settings().map_or(RoomMemberPlace::Group, |s| s.room_member_place);
            let layout = s.layouts.layout(&room.project).map(|(_, l)| l).unwrap_or_default();
            let otherwise = crate::layout::for_member(&layout, &members, how);
            let new_group = p.place.is_none()
                && matches!(&otherwise, MoveTo::Into { target: LayoutItem::Terminal { terminal }, .. }
                    if crate::layout::group_of(&layout, *terminal).is_none());
            let project = room.project.clone();
            let open = HostAgentsOpenParams {
                project: Some(room.project),
                agent: p.agent,
                model: p.model,
                effort: p.effort,
                place: p.place,
                name: Some(p.name.clone()),
                cwd: p.cwd,
                mode: p.mode,
            };
            let opened = start_agent(&s, &call.identity, call.cause.as_ref(), open, otherwise).await?;
            let mut member = Member::new(p.name, p.coordinator);
            member.opened = true;
            let seated = crate::handlers::rooms::seat_agent(&s, p.room, opened.terminal, member);
            // Its name or its place went while it started: no agent is left that thinks it is in the room.
            if let Err(e) = seated {
                let _ = s.close(opened.terminal);
                return Err(e);
            }
            // A group made for the room carries its title; one that was there keeps its name, or none.
            if new_group
                && let Some((_, l)) = s.layouts.layout(&project)
                && let Some(node) = crate::layout::group_of(&l, opened.terminal)
            {
                let _ = s.layouts.change(&project, LayoutChange::Rename { node, name: room.title });
            }
            Ok(opened)
        }
        .boxed()
    });
    // Only a member this room's plugin opened: one that joined by itself is the person's to take out (ADR 0069).
    r.add::<HostRoomsRemove>(|s, caller, p| {
        let cause = caller.cause();
        let room = own(s, &caller.identity, cause.as_ref(), p.room)?;
        let member = room.members.into_iter().find(|m| m.name == p.name);
        let member = member.ok_or_else(|| bad("that room has no member of this name"))?;
        if !member.opened {
            return Err(HandlerError(WireError::new(
                ErrorCode::Refused,
                "that member joined by itself: the person takes it out",
            )));
        }
        let t = member.terminal;
        // An agent's act closes only a tab it reaches: not one the person moved into a panel.
        let mut closed = p.close && agent_reaches(s, cause.as_ref(), t) && s.bar_untyped(t);
        let unbar = || s.terminal(t).inspect(|l| l.unbar_keys());
        if let Err(e) = s.desk.let_go(t, agent_of(cause.as_ref()), closed) {
            unbar();
            return Err(e.into());
        }
        if closed && let Err(e) = s.close(t) {
            eprintln!("rooms: terminal {} of a member let go did not close: {}", t.0, e.0.message);
            unbar();
            s.desk.tell_removed(t);
            closed = false;
        }
        Ok(HostRoomsRemoveResult { closed })
    });
    r.add::<HostRoomsInvite>(|s, caller, p| {
        let room = own(s, &caller.identity, caller.cause().as_ref(), p.room)?;
        may_seat(&room, &p.name)?;
        let invite = Invite { room: p.room, name: p.name, coordinator: p.coordinator };
        let invite = s.desk.invite(invite, std::time::Instant::now());
        Ok(HostRoomsInviteResult { invite: invite.ok_or_else(|| HandlerError::failed("no random numbers"))? })
    });
    r.add::<HostRoomsSend>(|s, caller, p| {
        own(s, &caller.identity, caller.cause().as_ref(), p.room)?;
        crate::handlers::rooms::send(s, p.room, RoomParty::Plugin, None, &p.to, &p.text)
    });
    r.add::<HostRoomsLog>(|s, caller, p| {
        own(s, &caller.identity, caller.cause().as_ref(), p.room)?;
        let (messages, more) = s.rooms.room_messages(p.room, p.after, p.before)?;
        Ok(RoomMessagesResult { messages, more })
    });
    r.add::<HostRoomsDocs>(|s, caller, p| {
        own(s, &caller.identity, caller.cause().as_ref(), p.room)?;
        Ok(RoomDocsResult { docs: s.rooms.room_docs(p.room)? })
    });
    r.add::<HostRoomsDoc>(|s, caller, p| {
        own(s, &caller.identity, caller.cause().as_ref(), p.room)?;
        Ok(RoomDocResult { text: s.rooms.room_doc(p.room, &p.path)? })
    });
    r.add::<HostRoomsPutDoc>(|s, caller, p| {
        own(s, &caller.identity, caller.cause().as_ref(), p.room)?;
        if names::area(&p.path) != Some(Area::Shared) {
            return Err(bad("a plugin writes under shared/: a member's area is that member's"));
        }
        s.rooms.put_room_doc(p.room, &p.path, &p.text, false)?;
        Ok(Empty {})
    });
    r.add::<HostRoomsEnd>(|s, caller, p| {
        own(s, &caller.identity, caller.cause().as_ref(), p.room)?;
        s.desk.end(p.room, &[])?;
        Ok(Empty {})
    });
    r.add::<HostRoomsDelete>(|s, caller, p| {
        own(s, &caller.identity, caller.cause().as_ref(), p.room)?;
        s.rooms.delete_room(p.room)?;
        Ok(Empty {})
    });
}
