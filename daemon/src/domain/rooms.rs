//! Rooms as the domain keeps them: rows for a room, its members, messages, unread marks and documents, and in memory a
//! [`Book`] per room. A change is made on a copy, committed, then swapped in and told to the owner's windows. The
//! gate's part ([`Do`]) goes back to the caller, who does it once the emit mutex is free.

use std::collections::{BTreeMap, BTreeSet};
use std::time::Instant;

use agentloft_protocol::{
    Docked, MoveTo, Opener, Overlay, PagePlace, PluginId, ProjectId, RoomChanged, RoomChangedData, RoomDeleted,
    RoomDeletedData, RoomDoc, RoomId, RoomInfo, RoomMember, RoomMessage, RoomParty, RoomPause, RoomSent, RoomSentTo,
    RoomWait, TerminalId, Zone,
};
use rusqlite::{Connection, Transaction, params};

use super::{Mem, SqlDomains, layouts};
use crate::layout;
use crate::ports::{DomainError, LayoutError, RoomChange, RoomDone, RoomSeat, Rooms};
use crate::rooms::book::{Book, Do, MAX_MEMBERS, Member, NotSent, Paused};
use crate::rooms::names;

#[cfg(test)]
#[path = "rooms_tests.rs"]
mod tests;

/// Rooms of a project that have not ended.
pub const MAX_OPEN: usize = 5;
/// Ended rooms kept a project: the oldest goes for a newer one.
pub const MAX_ENDED: usize = 20;
/// Messages kept a room, besides those somebody has not read.
pub const MAX_MESSAGES: u32 = 5000;
/// One document, and all of a room's, in bytes.
pub const MAX_DOC: usize = 256 * 1024;
pub const MAX_DOCS: usize = 20 * 1024 * 1024;
/// Documents a room holds.
const MAX_DOC_COUNT: usize = 1000;
/// Messages one call answers.
const PAGE: u32 = 100;

#[derive(Debug, Clone)]
pub(super) struct Room {
    project: ProjectId,
    plugin: PluginId,
    title: String,
    ended: bool,
    last: u32,
    docs: u32,
    /// The members in the order they joined.
    order: Vec<TerminalId>,
    book: Book,
    /// The person's latest Enter in a member's tab that the count has taken in.
    acted: Option<Instant>,
}

impl Room {
    pub(super) fn is_in(&self, project: &ProjectId) -> bool {
        &self.project == project
    }

    fn info(&self, id: RoomId) -> RoomInfo {
        let member = |t: &TerminalId| {
            let m = self.book.members().get(t)?;
            let wait = match (m.unread().is_empty(), m.told(), m.auto) {
                (true, ..) => None,
                (_, true, _) => Some(RoomWait::Told),
                (_, _, false) => Some(RoomWait::Off),
                _ => None,
            };
            Some(RoomMember {
                terminal: *t,
                name: m.name.clone(),
                coordinator: m.coordinator,
                unread: m.unread().len() as u32,
                auto: m.auto,
                opened: m.opened,
                wait,
            })
        };
        RoomInfo {
            id,
            project: self.project.clone(),
            title: self.title.clone(),
            plugin: self.plugin.clone(),
            paused: self.book.paused().filter(|_| !self.ended).map(|p| match p {
                Paused::Person => RoomPause::Person,
                Paused::Limit => RoomPause::Limit,
                Paused::Restart => RoomPause::Restart,
            }),
            ended: self.ended,
            members: self.order.iter().filter_map(member).collect(),
            last: self.last,
            docs: self.docs,
        }
    }

    /// Everyone leaves: the room has ended.
    fn empty(&mut self) -> Vec<Do> {
        self.ended = true;
        std::mem::take(&mut self.order).into_iter().flat_map(|t| self.book.leave(t)).collect()
    }
}

/// Before a start reads them: a member whose tab is gone leaves (a stop between its close and its leaving), and a
/// room nobody is in has ended, since its invites went with the daemon.
pub(super) fn sweep(tx: &Transaction<'_>) -> rusqlite::Result<()> {
    tx.execute("DELETE FROM room_members WHERE terminal NOT IN (SELECT id FROM terminals)", [])?;
    tx.execute("UPDATE rooms SET ended = 1 WHERE room NOT IN (SELECT room FROM room_members)", [])?;
    Ok(())
}

/// The rooms as stored, each paused; a member whose tab is not in `live` is left out (its row goes with the tab's).
pub(super) fn load(c: &Connection, live: &BTreeSet<TerminalId>) -> rusqlite::Result<BTreeMap<RoomId, Room>> {
    let mut unread: BTreeMap<TerminalId, Vec<u64>> = BTreeMap::new();
    let mut stmt = c.prepare("SELECT terminal, seq FROM room_unread ORDER BY terminal, seq")?;
    for row in stmt.query_map([], |r| Ok((TerminalId(r.get(0)?), r.get::<_, i64>(1)?)))? {
        let (t, seq) = row?;
        unread.entry(t).or_default().push(seq as u64);
    }
    type Row = (TerminalId, Member, Vec<u64>);
    let mut members: BTreeMap<RoomId, Vec<Row>> = BTreeMap::new();
    let mut stmt =
        c.prepare("SELECT terminal, room, name, coordinator, auto, opened FROM room_members ORDER BY joined")?;
    let rows = stmt.query_map([], |r| {
        let mut m = Member::new(r.get(2)?, r.get(3)?);
        m.auto = r.get(4)?;
        m.opened = r.get(5)?;
        Ok((TerminalId(r.get(0)?), RoomId(r.get(1)?), m))
    })?;
    for row in rows {
        let (t, room, m) = row?;
        if live.contains(&t) {
            members.entry(room).or_default().push((t, m, unread.remove(&t).unwrap_or_default()));
        }
    }
    let mut stmt = c.prepare("SELECT room, project, plugin, title, ended, last FROM rooms")?;
    stmt.query_map([], |r| {
        let id = RoomId(r.get(0)?);
        let here = members.remove(&id).unwrap_or_default();
        let room = Room {
            project: ProjectId(r.get(1)?),
            plugin: PluginId(r.get(2)?),
            title: r.get(3)?,
            ended: r.get(4)?,
            last: r.get(5)?,
            docs: 0,
            order: here.iter().map(|(t, ..)| *t).collect(),
            book: Book::restored(here),
            acted: None,
        };
        Ok((id, room))
    })?
    .collect()
}

pub(super) fn of_project(rooms: &BTreeMap<RoomId, Room>, project: &ProjectId) -> BTreeSet<RoomId> {
    rooms.iter().filter(|(_, r)| &r.project == project).map(|(id, _)| *id).collect()
}

pub(super) fn infos(m: &Mem) -> Vec<RoomInfo> {
    m.rooms.iter().filter(|(_, r)| m.project(&r.project).is_some()).map(|(id, r)| r.info(*id)).collect()
}

/// The project a room is in, and the plugin that made it.
pub(super) fn owner_of(m: &Mem, id: RoomId) -> Option<(&ProjectId, &PluginId)> {
    m.rooms.get(&id).map(|r| (&r.project, &r.plugin))
}

/// The room a terminal is in.
fn seat(m: &Mem, terminal: TerminalId) -> Option<RoomId> {
    m.rooms.iter().find(|(_, r)| r.book.members().contains_key(&terminal)).map(|(id, _)| *id)
}

fn party(p: &RoomParty) -> String {
    serde_json::to_string(p).expect("a party is plain data")
}

/// Writes message `seq` with who has not read it, and lets old messages everybody read go.
fn insert(
    tx: &Transaction<'_>,
    id: RoomId,
    msg: &RoomMessage,
    unread: impl IntoIterator<Item = TerminalId>,
) -> rusqlite::Result<()> {
    tx.execute(
        "INSERT INTO room_messages (room, seq, sender, recipient, text, at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![id.0, msg.seq, party(&msg.from), party(&msg.to), msg.text, msg.at as i64],
    )?;
    for t in unread {
        tx.execute("INSERT INTO room_unread (terminal, room, seq) VALUES (?1, ?2, ?3)", [t.0, id.0, msg.seq])?;
    }
    tx.execute("UPDATE rooms SET last = ?1 WHERE room = ?2", [msg.seq, id.0])?;
    tx.execute(
        "DELETE FROM room_messages WHERE room = ?1 AND seq <= ?2 - ?3
         AND NOT EXISTS (SELECT 1 FROM room_unread u WHERE u.room = ?1 AND u.seq = room_messages.seq)",
        params![id.0, i64::from(msg.seq), i64::from(MAX_MESSAGES)],
    )?;
    Ok(())
}

fn message(r: &rusqlite::Row<'_>) -> rusqlite::Result<RoomMessage> {
    let party = |i: usize| -> rusqlite::Result<RoomParty> {
        Ok(serde_json::from_str(&r.get::<_, String>(i)?).unwrap_or(RoomParty::System))
    };
    Ok(RoomMessage { seq: r.get(0)?, from: party(1)?, to: party(2)?, text: r.get(3)?, at: r.get::<_, i64>(4)? as f64 })
}

const COLUMNS: &str = "seq, sender, recipient, text, at";

impl SqlDomains {
    fn send_room(&self, id: RoomId) {
        let info = self.read().rooms.get(&id).map(|r| r.info(id));
        if let Some(room) = info {
            self.send::<RoomChanged>(&RoomChangedData { room });
        }
    }

    /// A copy of a live project's room, to change.
    fn room_copy(&self, id: RoomId) -> Result<Room, DomainError> {
        let m = self.read();
        let r = m.rooms.get(&id).filter(|r| m.project(&r.project).is_some()).ok_or(DomainError::NotFound)?;
        Ok(r.clone())
    }

    /// Swaps in a changed room and tells the owner's windows, when they would see a difference.
    fn room_kept(&self, id: RoomId, room: Room) {
        let changed = {
            let mut m = self.write();
            let before = m.rooms.get(&id).map(|r| r.info(id));
            let after = room.info(id);
            m.rooms.insert(id, room);
            before != Some(after)
        };
        if changed {
            self.send_room(id);
        }
    }

    /// The project's layout with the room's pane taken out (`None`) or put at a place.
    fn put_room(&self, id: RoomId, project: &ProjectId, place: Option<(PagePlace, Opener)>) -> Result<(), LayoutError> {
        let before = self.read().layouts.get(project).map(|k| k.layout.clone()).unwrap_or_default();
        let shows = Docked::Room { room: id };
        let mint = &mut layouts::new_node;
        let after = match place {
            None => layout::remove(&before, id),
            Some((PagePlace::Panel, _)) => {
                layout::insert(&before, shows, &MoveTo::Dock { zone: Zone::Right, before: None }, mint)
                    .map_err(LayoutError::Refused)?
            }
            Some((PagePlace::Tab, _)) => {
                layout::insert(&before, shows, &MoveTo::Tab { before: None }, mint).map_err(LayoutError::Refused)?
            }
            Some((PagePlace::Overlay, opener)) => {
                layout::push_overlay(&before, Overlay { shows, size: None, opener }).map_err(LayoutError::Refused)?
            }
        };
        if after == before {
            return Ok(());
        }
        self.store.transact(|tx| layouts::save(tx, project, &after).map_err(DomainError::from))?;
        {
            let mut m = self.write();
            m.layouts.entry(project.clone()).or_default().layout = after;
            m.bump(project);
        }
        self.send_layout(project);
        Ok(())
    }

    fn drop_room(&self, id: RoomId, project: &ProjectId) -> Result<(), DomainError> {
        // A pane of a room that is gone would only be repaired at the next start.
        let _ = self.put_room(id, project, None);
        self.store.transact(|tx| {
            tx.execute("DELETE FROM rooms WHERE room = ?1", [id.0])?;
            Ok::<_, DomainError>(())
        })?;
        self.write().rooms.remove(&id);
        self.send::<RoomDeleted>(&RoomDeletedData { project: project.clone(), room: id });
        Ok(())
    }
}

impl Rooms for SqlDomains {
    fn make_room(&self, project: &ProjectId, plugin: &PluginId, title: &str) -> Result<RoomId, DomainError> {
        let title = names::title(title).ok_or_else(|| {
            DomainError::Invalid("a room's title is one line of plain text, at most 80 characters".into())
        })?;
        let _emit = self.emitting();
        let (id, oldest) = {
            let m = self.read();
            m.project(project).ok_or(DomainError::NotFound)?;
            let here = |ended: bool| m.rooms.iter().filter(move |(_, r)| &r.project == project && r.ended == ended);
            if here(false).count() >= MAX_OPEN {
                return Err(DomainError::Invalid(format!("this project has {MAX_OPEN} rooms already: end one first")));
            }
            let oldest = (here(true).count() >= MAX_ENDED).then(|| here(true).map(|(id, _)| *id).next()).flatten();
            let id = u32::try_from(m.next_room).ok().filter(|n| *n > 0).map(RoomId);
            (id.ok_or_else(|| DomainError::Store("no room ids left".into()))?, oldest)
        };
        if let Some(old) = oldest {
            self.drop_room(old, project)?;
        }
        self.store.transact(|tx| {
            tx.execute(
                "INSERT INTO rooms (room, project, plugin, title) VALUES (?1, ?2, ?3, ?4)",
                params![id.0, project.0, plugin.0, title],
            )?;
            tx.execute("UPDATE meta SET value = ?1 WHERE key = 'next_room_id'", [(u64::from(id.0) + 1).to_string()])?;
            Ok::<_, DomainError>(())
        })?;
        let room = Room {
            project: project.clone(),
            plugin: plugin.clone(),
            title,
            ended: false,
            last: 0,
            docs: 0,
            order: Vec::new(),
            book: Book::default(),
            acted: None,
        };
        self.write().next_room = u64::from(id.0) + 1;
        self.room_kept(id, room);
        // Shown quietly in the right panel; a full panel only means the person opens it from a member's tab.
        let _ = self.put_room(id, project, Some((PagePlace::Panel, Opener::Plugin { plugin: plugin.clone() })));
        Ok(id)
    }

    fn room(&self, id: RoomId) -> Option<RoomInfo> {
        self.read().rooms.get(&id).map(|r| r.info(id))
    }

    fn all_rooms(&self) -> Vec<RoomInfo> {
        infos(&self.read())
    }

    fn seat(&self, terminal: TerminalId) -> Option<RoomSeat> {
        let m = self.read();
        let room = seat(&m, terminal)?;
        let me = &m.rooms[&room].book.members()[&terminal];
        Some(RoomSeat { room, name: me.name.clone(), coordinator: me.coordinator })
    }

    fn line_waits(&self, terminal: TerminalId) -> Option<usize> {
        let m = self.read();
        let me = &m.rooms[&seat(&m, terminal)?].book.members()[&terminal];
        me.waits().then(|| me.unread().len())
    }

    fn join_room(&self, id: RoomId, terminal: TerminalId, member: Member) -> Result<(), DomainError> {
        let (name, coordinator, opened) = (member.name.clone(), member.coordinator, member.opened);
        let bad = |why: &str| Err(DomainError::Invalid(why.into()));
        if !names::member(&name) {
            return bad("a member's name is lowercase letters, digits and dashes, and not a reserved word");
        }
        let _emit = self.emitting();
        let mut room = self.room_copy(id)?;
        {
            let m = self.read();
            if seat(&m, terminal).is_some() {
                return bad("this tab is in a room already: leave it first");
            }
            m.terminal(terminal).filter(|t| t.project == room.project).ok_or(DomainError::NotFound)?;
        }
        if room.ended {
            return bad("that room has ended");
        }
        if room.order.len() >= MAX_MEMBERS {
            return bad("that room is full");
        }
        if !room.book.join(terminal, member) {
            return bad("that room has a member of this name already");
        }
        room.order.push(terminal);
        self.store.transact(|tx| {
            tx.execute(
                "INSERT INTO room_members (terminal, room, name, coordinator, opened, joined)
                 VALUES (?1, ?2, ?3, ?4, ?5, (SELECT coalesce(max(joined), 0) + 1 FROM room_members))",
                params![terminal.0, id.0, name, coordinator, opened],
            )?;
            Ok::<_, DomainError>(())
        })?;
        self.room_kept(id, room);
        Ok(())
    }

    fn leave_room(
        &self,
        terminal: TerminalId,
        tell: Option<&str>,
        by: Option<TerminalId>,
        now: i64,
    ) -> Result<Vec<Do>, DomainError> {
        let _emit = self.emitting();
        let id = seat(&self.read(), terminal).ok_or(DomainError::NotFound)?;
        let mut room = self.room_copy(id)?;
        let name = room.book.members()[&terminal].name.clone();
        let mut does = room.book.leave(terminal);
        room.order.retain(|t| *t != terminal);
        let mut note = None;
        if room.order.is_empty() {
            room.ended = true;
        } else if let Some(why) = tell {
            let seq = room.last + 1;
            let coordinators: Vec<TerminalId> =
                room.book.members().iter().filter(|(t, m)| m.coordinator && Some(**t) != by).map(|(t, _)| *t).collect();
            let mut unread = Vec::new();
            for t in coordinators {
                if let Ok(d) = room.book.send(t, u64::from(seq)) {
                    does.extend(d);
                    unread.push(t);
                }
            }
            room.last = seq;
            let text = format!("{name} left: {why}");
            let msg = RoomMessage { seq, from: RoomParty::System, to: RoomParty::All, text, at: now as f64 };
            note = Some((msg, unread));
        }
        self.store.transact(|tx| {
            tx.execute("DELETE FROM room_members WHERE terminal = ?1", [terminal.0])?;
            tx.execute("UPDATE rooms SET ended = ?1 WHERE room = ?2", params![room.ended, id.0])?;
            if let Some((msg, unread)) = &note {
                insert(tx, id, msg, unread.iter().copied())?;
            }
            Ok::<_, DomainError>(())
        })?;
        self.room_kept(id, room);
        Ok(does)
    }

    fn send_room_message(
        &self,
        id: RoomId,
        from: RoomParty,
        to: Option<&str>,
        text: &str,
        now: i64,
    ) -> Result<RoomDone, DomainError> {
        let _emit = self.emitting();
        let mut room = self.room_copy(id)?;
        if room.ended {
            return Err(DomainError::Invalid("the room has ended".into()));
        }
        let own = match &from {
            RoomParty::Member { name } => room.book.named(name),
            _ => None,
        };
        // Removed since its call began: nothing goes out in the name of one who left.
        if own.is_none() && matches!(from, RoomParty::Member { .. }) {
            return Err(DomainError::Invalid("this tab is not in a room".into()));
        }
        let recipients: Vec<TerminalId> = match to {
            Some(name) => {
                let t = room.book.named(name).filter(|t| Some(*t) != own);
                vec![t.ok_or_else(|| DomainError::Invalid(format!("the room has no other member called {name}")))?]
            }
            None => room.order.iter().copied().filter(|t| Some(*t) != own).collect(),
        };
        if recipients.is_empty() {
            return Err(DomainError::Invalid("nobody else is in the room".into()));
        }
        let seq = room.last.checked_add(1).ok_or_else(|| DomainError::Store("no message numbers left".into()))?;
        let (mut does, mut sent, mut unread) = (Vec::new(), Vec::new(), Vec::new());
        for t in recipients {
            let how = match room.book.send(t, u64::from(seq)) {
                Ok(d) => {
                    does.extend(d);
                    unread.push(t);
                    let told = room.book.paused().is_none() && room.book.members()[&t].auto;
                    if told { RoomSent::Sent } else { RoomSent::Held }
                }
                Err(NotSent::Full | NotSent::Gone) => RoomSent::Full,
            };
            sent.push(RoomSentTo { name: room.book.members()[&t].name.clone(), sent: how });
        }
        // Sent to nobody: no message.
        if unread.is_empty() {
            return Ok(RoomDone { sent, does });
        }
        room.last = seq;
        let to = to.map_or(RoomParty::All, |name| RoomParty::Member { name: name.into() });
        let msg = RoomMessage { seq, from, to, text: text.into(), at: now as f64 };
        self.store.transact(|tx| insert(tx, id, &msg, unread).map_err(DomainError::from))?;
        self.room_kept(id, room);
        Ok(RoomDone { sent, does })
    }

    fn change_room(&self, id: RoomId, change: RoomChange) -> Result<Vec<Do>, DomainError> {
        let _emit = self.emitting();
        let mut room = self.room_copy(id)?;
        // A line the gate typed as the room ended says nothing any more.
        if room.ended {
            return match change {
                RoomChange::Typed { .. } | RoomChange::Dropped { .. } => Ok(Vec::new()),
                _ => Err(DomainError::Invalid("the room has ended".into())),
            };
        }
        let member = |room: &Room, t: TerminalId| {
            room.book.members().contains_key(&t).then_some(()).ok_or(DomainError::NotFound)
        };
        let does = match change {
            RoomChange::Typed { terminal, person } => {
                if person > room.acted {
                    room.acted = person;
                    room.book.person_acted();
                }
                let limit = self.read().settings.room_pause_after;
                room.book.typed(terminal, limit)
            }
            RoomChange::Dropped { terminal } => {
                room.book.dropped(terminal);
                Vec::new()
            }
            RoomChange::Pause => room.book.pause(Paused::Person),
            RoomChange::Resume => room.book.resume(),
            RoomChange::Deliver { terminal } => {
                member(&room, terminal)?;
                room.book.deliver_now(terminal)
            }
            RoomChange::Auto { terminal, on } => {
                member(&room, terminal)?;
                self.store.transact(|tx| {
                    tx.execute("UPDATE room_members SET auto = ?1 WHERE terminal = ?2", params![on, terminal.0])?;
                    Ok::<_, DomainError>(())
                })?;
                room.book.set_auto(terminal, on)
            }
            RoomChange::Read { terminal, seqs } => {
                member(&room, terminal)?;
                self.store.transact(|tx| {
                    for seq in &seqs {
                        tx.execute("DELETE FROM room_unread WHERE terminal = ?1 AND seq = ?2", [terminal.0, *seq])?;
                    }
                    Ok::<_, DomainError>(())
                })?;
                let seqs: Vec<u64> = seqs.into_iter().map(u64::from).collect();
                room.book.read(terminal, &seqs)
            }
            RoomChange::End => {
                let does = room.empty();
                self.store.transact(|tx| {
                    tx.execute("UPDATE rooms SET ended = 1 WHERE room = ?1", [id.0])?;
                    tx.execute("DELETE FROM room_members WHERE room = ?1", [id.0])?;
                    Ok::<_, DomainError>(())
                })?;
                does
            }
        };
        self.room_kept(id, room);
        Ok(does)
    }

    fn delete_room(&self, id: RoomId) -> Result<(), DomainError> {
        let _emit = self.emitting();
        let room = self.room_copy(id)?;
        if !room.ended {
            return Err(DomainError::Invalid("end the room first".into()));
        }
        self.drop_room(id, &room.project)
    }

    fn place_room(&self, id: RoomId, place: Option<PagePlace>, by: Opener) -> Result<(), LayoutError> {
        let _emit = self.emitting();
        let project = self.room_copy(id)?.project;
        let now = {
            let m = self.read();
            m.layouts.get(&project).and_then(|k| layout::place_of(&k.layout, id))
        };
        match (place, now) {
            // Asked only to be seen, and it is.
            (None, Some(_)) => Ok(()),
            (place, _) => {
                let place = place.unwrap_or(PagePlace::Panel);
                self.put_room(id, &project, Some((place, by)))
            }
        }
    }

    fn hide_room(&self, id: RoomId) -> Result<(), LayoutError> {
        let _emit = self.emitting();
        let project = self.room_copy(id)?.project;
        self.put_room(id, &project, None)
    }

    fn room_messages(
        &self,
        id: RoomId,
        after: Option<u32>,
        before: Option<u32>,
    ) -> Result<(Vec<RoomMessage>, bool), DomainError> {
        // One more than a page tells whether there are more. After a number: the next ones; else the latest before one.
        let order = if after.is_some() { "ASC" } else { "DESC" };
        let sql = format!(
            "SELECT {COLUMNS} FROM room_messages WHERE room = ?1 AND seq > ?2 AND seq < ?3 ORDER BY seq {order} LIMIT ?4"
        );
        let (from, to) = (i64::from(after.unwrap_or(0)), before.map_or(i64::MAX, i64::from));
        let mut got: Vec<RoomMessage> = self
            .store
            .read(|c| c.prepare(&sql)?.query_map(params![id.0, from, to, PAGE + 1], message)?.collect())
            .map_err(DomainError::from)?;
        let more = got.len() > PAGE as usize;
        got.truncate(PAGE as usize);
        if after.is_none() {
            got.reverse();
        }
        Ok((got, more))
    }

    fn unread_messages(&self, terminal: TerminalId) -> Result<Vec<RoomMessage>, DomainError> {
        let sql = "SELECT m.seq, m.sender, m.recipient, m.text, m.at FROM room_unread u
                   JOIN room_messages m ON m.room = u.room AND m.seq = u.seq WHERE u.terminal = ?1 ORDER BY m.seq";
        self.store.read(|c| c.prepare(sql)?.query_map([terminal.0], message)?.collect()).map_err(DomainError::from)
    }

    fn room_docs(&self, id: RoomId) -> Result<Vec<RoomDoc>, DomainError> {
        let sql = "SELECT path, length(CAST(text AS BLOB)) FROM room_docs WHERE room = ?1 ORDER BY path";
        let row = |r: &rusqlite::Row<'_>| Ok(RoomDoc { path: r.get(0)?, bytes: r.get(1)? });
        self.store.read(|c| c.prepare(sql)?.query_map([id.0], row)?.collect()).map_err(DomainError::from)
    }

    fn room_doc(&self, id: RoomId, path: &str) -> Result<String, DomainError> {
        let sql = "SELECT text FROM room_docs WHERE room = ?1 AND path = ?2";
        let row = self.store.read(|c| {
            let mut stmt = c.prepare(sql)?;
            let mut rows = stmt.query_map(params![id.0, path], |r| r.get::<_, String>(0))?;
            rows.next().transpose()
        });
        row.map_err(DomainError::from)?.ok_or(DomainError::NotFound)
    }

    fn put_room_doc(&self, id: RoomId, path: &str, text: &str, append: bool) -> Result<(), DomainError> {
        let bad = |why: &str| Err(DomainError::Invalid(why.into()));
        if names::area(path).is_none() {
            return bad("a document's path is shared/<name> or members/<you>/<name>");
        }
        if !names::is_document(text) {
            return bad("a document is plain text, with no control or invisible character");
        }
        let _emit = self.emitting();
        let mut room = self.room_copy(id)?;
        if room.ended {
            return bad("the room has ended");
        }
        // Read and written in one transaction: two members appending to one document lose nothing.
        self.store.transact(|tx| {
            let mut whole = String::new();
            let (mut others, mut count) = (0usize, 0usize);
            {
                let mut stmt = tx.prepare("SELECT path, length(CAST(text AS BLOB)) FROM room_docs WHERE room = ?1")?;
                let mut rows = stmt.query([id.0])?;
                while let Some(r) = rows.next()? {
                    if r.get::<_, String>(0)? != path {
                        others += r.get::<_, usize>(1)?;
                        count += 1;
                    }
                }
            }
            if append {
                let mut stmt = tx.prepare("SELECT text FROM room_docs WHERE room = ?1 AND path = ?2")?;
                let mut rows = stmt.query(params![id.0, path])?;
                if let Some(r) = rows.next()? {
                    whole = r.get(0)?;
                }
            }
            whole.push_str(text);
            if whole.len() > MAX_DOC {
                return bad("a document is at most 256 KiB");
            }
            if others + whole.len() > MAX_DOCS || count >= MAX_DOC_COUNT {
                return bad("the room's documents are full (20 MiB): replace one with a shorter text");
            }
            tx.execute(
                "INSERT INTO room_docs (room, path, text) VALUES (?1, ?2, ?3)
                 ON CONFLICT (room, path) DO UPDATE SET text = excluded.text",
                params![id.0, path, whole],
            )?;
            Ok(())
        })?;
        room.docs = room.docs.wrapping_add(1);
        self.room_kept(id, room);
        Ok(())
    }
}
