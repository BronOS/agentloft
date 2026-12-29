//! Where rooms meet the rest of the daemon: the send gate, invites, and how often a member may send.
//!
//! A room's change says whose line to look at again; the desk then makes the gate match what the book says *now*, under
//! one lock. So two changes that reach the gate in the wrong order still leave it right.

use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use agentloft_protocol::{PluginId, ProjectId, RoomId, TerminalId};

use super::book::{self, Do};
use crate::agents::gate::Gate;
use crate::ports::{Clock, DomainError, RoomChange, Rooms};

/// How long an invite may be used.
const INVITE_FOR: Duration = Duration::from_secs(600);
/// Invites waiting, over every room: the oldest goes first.
const INVITES: usize = 200;
/// Sends a minute from one member, and into one room.
pub const MEMBER_SENDS: usize = 20;
pub const ROOM_SENDS: usize = 60;
const MINUTE: Duration = Duration::from_secs(60);

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Invite {
    pub room: RoomId,
    pub name: String,
    pub coordinator: bool,
}

/// What a member that is out of its room, by no act of its own, is told: fixed lines, as the one about messages is.
/// Short enough to be read whole in the tab's queue.
pub const ENDED: &str = "Your room has ended: nobody there gets your messages now. No need to answer.";
pub const REMOVED: &str = "You were taken out of your room: its members no longer get your messages.";

/// A last line for a tab that is in no room now. In memory only: a restart forgets it.
struct Parting {
    line: &'static str,
    /// The gate has it: what the gate types from now on is this line, not one from before.
    queued: bool,
}

/// Whose sends are counted: a member's, or the whole room's.
type Sender = (RoomId, Option<TerminalId>);

pub struct Desk {
    rooms: Arc<dyn Rooms>,
    gate: Arc<Gate>,
    clock: Arc<dyn Clock>,
    /// Held while the book is read and the gate made to match it; never while a text is delivered.
    matching: Mutex<()>,
    partings: Mutex<HashMap<TerminalId, Parting>>,
    invites: Mutex<Vec<(String, Instant, Invite)>>,
    sends: Mutex<HashMap<Sender, VecDeque<Instant>>>,
}

impl Desk {
    pub fn new(rooms: Arc<dyn Rooms>, gate: Arc<Gate>, clock: Arc<dyn Clock>) -> Desk {
        Desk {
            rooms,
            gate,
            clock,
            matching: Mutex::default(),
            partings: Mutex::default(),
            invites: Mutex::default(),
            sends: Mutex::default(),
        }
    }

    pub fn now(&self) -> i64 {
        self.clock.now().0
    }

    /// Does in the gate what a change asked for.
    pub fn act(&self, does: Vec<Do>) {
        for d in does {
            self.sync(d.terminal());
        }
    }

    /// Makes the gate hold the member's line, with its count, exactly when the book says it waits; for a tab out of its
    /// room, its last line.
    pub fn sync(&self, terminal: TerminalId) {
        let queued = {
            let _one = self.matching.lock().expect("rooms lock");
            let mut partings = self.partings.lock().expect("partings lock");
            // In a room again: the last one's end is no news.
            if self.rooms.seat(terminal).is_some() {
                partings.remove(&terminal);
            }
            let last = partings.get_mut(&terminal).map(|p| {
                p.queued = true;
                p.line.to_string()
            });
            match self.rooms.line_waits(terminal).map(book::line).or(last) {
                Some(line) => self.gate.tell(terminal, line),
                None => {
                    self.gate.untell(terminal);
                    false
                }
            }
        };
        // Outside the lock: a delivery reports back here.
        if queued {
            self.gate.try_deliver(terminal);
        }
    }

    /// The gate typed a member's line. `person` gives when the person last pressed Enter in a tab.
    pub fn typed(&self, terminal: TerminalId, person: &dyn Fn(TerminalId) -> Option<Instant>) {
        let Some(room) = self.rooms.seat(terminal).and_then(|s| self.rooms.room(s.room)) else {
            return self.parted(terminal);
        };
        let person = room.members.iter().filter_map(|m| person(m.terminal)).max();
        let does = self.rooms.change_room(room.id, RoomChange::Typed { terminal, person });
        self.act(does.unwrap_or_default());
        // A message that came as the line was typed put another one in the gate; the agent reads both at once.
        self.sync(terminal);
    }

    /// The gate dropped a member's line: the person took it out of the queue, or the adapter was turned off.
    pub fn dropped(&self, terminal: TerminalId) {
        if let Some(seat) = self.rooms.seat(terminal) {
            let _ = self.rooms.change_room(seat.room, RoomChange::Dropped { terminal });
        } else {
            self.parted(terminal);
        }
    }

    /// The gate typed or dropped the line of a tab in no room: its last line, once the gate had it.
    fn parted(&self, terminal: TerminalId) {
        let mut partings = self.partings.lock().expect("partings lock");
        if partings.get(&terminal).is_some_and(|p| p.queued) {
            partings.remove(&terminal);
        }
    }

    /// Ends a room. Its members are told, except those in `closing`, whose tabs close with it, and those the person
    /// keeps from being typed to ("Deliver automatically" is off).
    pub fn end(&self, room: RoomId, closing: &[TerminalId]) -> Result<(), DomainError> {
        let members = self.rooms.room(room).map(|r| r.members).unwrap_or_default();
        let does = self.rooms.change_room(room, RoomChange::End)?;
        self.act(does);
        for m in members.into_iter().filter(|m| m.auto && !closing.contains(&m.terminal)) {
            self.part(m.terminal, ENDED);
        }
        Ok(())
    }

    /// The person takes a member out of its room; it is told, unless automatic delivery is off.
    pub fn remove(&self, room: RoomId, terminal: TerminalId) -> Result<(), DomainError> {
        let member = self.rooms.room(room).and_then(|r| r.members.into_iter().find(|m| m.terminal == terminal));
        let auto = member.ok_or(DomainError::NotFound)?.auto;
        let does = self.rooms.leave_room(terminal, Some("the person removed it"), None, self.now())?;
        self.act(does);
        if auto {
            self.part(terminal, REMOVED);
        }
        Ok(())
    }

    /// A plugin takes out a member it opened, for `by` when an agent asked it to: that one is not told what it did. The
    /// member is told unless its tab closes now.
    pub fn let_go(&self, terminal: TerminalId, by: Option<TerminalId>, closing: bool) -> Result<(), DomainError> {
        let auto = self.rooms.seat(terminal).and_then(|s| self.rooms.room(s.room));
        let auto = auto.is_some_and(|r| r.members.iter().any(|m| m.terminal == terminal && m.auto));
        let does = self.rooms.leave_room(terminal, Some("the room's plugin removed it"), by, self.now())?;
        self.act(does);
        if auto && !closing {
            self.part(terminal, REMOVED);
        }
        Ok(())
    }

    /// The tab of a member let go did not close after all.
    pub fn tell_removed(&self, terminal: TerminalId) {
        self.part(terminal, REMOVED);
    }

    fn part(&self, terminal: TerminalId, line: &'static str) {
        self.partings.lock().expect("partings lock").insert(terminal, Parting { line, queued: false });
        self.sync(terminal);
    }

    /// A tab's member leaves its room, if it is in one; `why` is told to the coordinators.
    pub fn leave(&self, terminal: TerminalId, why: &str) {
        self.partings.lock().expect("partings lock").remove(&terminal);
        if self.rooms.seat(terminal).is_none() {
            return;
        }
        match self.rooms.leave_room(terminal, Some(why), None, self.now()) {
            Ok(does) => self.act(does),
            Err(e) => eprintln!("rooms: terminal {} was not taken out of its room: {e:?}", terminal.0),
        }
        self.sync(terminal);
    }

    /// Ends the open rooms whose plugin is not on in the room's project any more.
    pub fn end_unless(&self, on: &dyn Fn(&PluginId, &ProjectId) -> bool) {
        for room in self.rooms.all_rooms().into_iter().filter(|r| !r.ended && !on(&r.plugin, &r.project)) {
            if let Err(e) = self.end(room.id, &[]) {
                eprintln!("rooms: room {} of a plugin turned off was not ended: {e:?}", room.id.0);
            }
        }
    }

    /// An invite's text: whoever gives it back within ten minutes joins as `name`, once.
    pub fn invite(&self, invite: Invite, now: Instant) -> Option<String> {
        let text = crate::auth::Secret::mint().ok()?.text()[..22].to_string();
        let mut all = self.invites.lock().expect("invites lock");
        all.retain(|(_, at, _)| now.saturating_duration_since(*at) < INVITE_FOR);
        if all.len() >= INVITES {
            all.remove(0);
        }
        all.push((text.clone(), now, invite));
        Some(text)
    }

    /// Takes an invite out, while it may be used, with when it was made: no one else can use it now.
    pub fn take_invite(&self, text: &str, now: Instant) -> Option<(Instant, Invite)> {
        let mut all = self.invites.lock().expect("invites lock");
        let fresh = |at: &Instant| now.saturating_duration_since(*at) < INVITE_FOR;
        let at = all.iter().position(|(t, at, _)| t == text && fresh(at))?;
        let (_, made, invite) = all.remove(at);
        Some((made, invite))
    }

    /// Puts back an invite whose join was refused, as old as it was.
    pub fn give_back(&self, text: &str, made: Instant, invite: Invite) {
        let mut all = self.invites.lock().expect("invites lock");
        let at = all.partition_point(|(_, m, _)| *m <= made);
        all.insert(at, (text.into(), made, invite));
    }

    /// Counts a send from a member, or from the plugin (none); false when it is over the minute's cap, uncounted.
    pub fn may_send(&self, room: RoomId, member: Option<TerminalId>, now: Instant) -> bool {
        let mut sends = self.sends.lock().expect("sends lock");
        sends.retain(|_, at| {
            at.retain(|t| now.saturating_duration_since(*t) < MINUTE);
            !at.is_empty()
        });
        let count = |k: &(RoomId, Option<TerminalId>)| sends.get(k).map_or(0, VecDeque::len);
        let whole: usize = sends.iter().filter(|((r, _), _)| *r == room).map(|(_, at)| at.len()).sum();
        if whole >= ROOM_SENDS || (member.is_some() && count(&(room, member)) >= MEMBER_SENDS) {
            return false;
        }
        sends.entry((room, member)).or_default().push_back(now);
        true
    }
}

#[cfg(test)]
#[path = "desk_tests.rs"]
mod tests;
