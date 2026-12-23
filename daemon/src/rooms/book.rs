//! One room's delivery, as a pure state machine. A member with unread messages is told so by one fixed line typed
//! through the send gate; it reads them itself. The book says when to queue that line, when to change its count and when
//! to withdraw it; the caller does it and says back what became of it.
//!
//! What always holds (`delivery_property`): at most one line waits for a member; none waits in a paused room, for a
//! member that left or read everything, or, unless the person asked, for one whose automatic delivery is off; and a
//! message stays unread until its member confirmed it.

use std::collections::BTreeMap;

use agentloft_protocol::TerminalId;

/// Members a room holds.
pub const MAX_MEMBERS: usize = 20;
/// Unread messages one member may have.
pub const MAX_UNREAD: usize = 100;

/// Why a room is paused.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Paused {
    /// The person paused it.
    Person,
    /// It told its members this many times with no input from the person.
    Limit,
    /// The daemon restarted.
    Restart,
}

/// Where the line that tells a member stands.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Line {
    /// None was asked for since the latest message.
    None,
    /// It waits in the send gate.
    Queued,
    /// It was typed: the agent was told of every message up to now.
    Typed,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Member {
    pub name: String,
    pub coordinator: bool,
    /// "Deliver automatically": the person's alone to turn off.
    pub auto: bool,
    /// Its tab was opened for the room.
    pub opened: bool,
    /// The messages it has not confirmed, oldest first, by their number in the room.
    unread: Vec<u64>,
    line: Line,
    /// The person pressed Deliver now: it is told although automatic delivery is off.
    asked: bool,
}

impl Member {
    pub fn new(name: String, coordinator: bool) -> Member {
        Member { name, coordinator, auto: true, opened: false, unread: Vec::new(), line: Line::None, asked: false }
    }

    pub fn unread(&self) -> &[u64] {
        &self.unread
    }

    /// Whether its line waits in the gate.
    pub fn waits(&self) -> bool {
        self.line == Line::Queued
    }

    /// It was told of everything unread, and has not read it.
    pub fn told(&self) -> bool {
        self.line == Line::Typed && !self.unread.is_empty()
    }
}

/// What the caller does in the send gate.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Do {
    /// Queue the line for this member, or, when it already waits there, change its count.
    Tell { terminal: TerminalId, unread: usize },
    /// Take the waiting line back.
    Withdraw { terminal: TerminalId },
}

impl Do {
    pub fn terminal(&self) -> TerminalId {
        match self {
            Do::Tell { terminal, .. } | Do::Withdraw { terminal } => *terminal,
        }
    }
}

/// Why a message did not reach a member's queue.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NotSent {
    /// It has [`MAX_UNREAD`] unread already.
    Full,
    /// No such member.
    Gone,
}

#[derive(Debug, Clone, Default)]
pub struct Book {
    members: BTreeMap<TerminalId, Member>,
    paused: Option<Paused>,
    /// Lines typed since the person last acted here.
    typed: u32,
}

impl Book {
    /// A room as the store kept it. After a restart it is paused, and every line that waited is gone with the gate.
    pub fn restored(members: impl IntoIterator<Item = (TerminalId, Member, Vec<u64>)>) -> Book {
        let members = members
            .into_iter()
            .map(|(t, m, unread)| (t, Member { unread, line: Line::None, asked: false, ..m }))
            .collect();
        Book { members, paused: Some(Paused::Restart), typed: 0 }
    }

    pub fn members(&self) -> &BTreeMap<TerminalId, Member> {
        &self.members
    }

    pub fn paused(&self) -> Option<Paused> {
        self.paused
    }

    /// The terminal of the member with this name.
    pub fn named(&self, name: &str) -> Option<TerminalId> {
        self.members.iter().find(|(_, m)| m.name == name).map(|(t, _)| *t)
    }

    /// Adds a member; false when the room is full, the name is taken or the tab is in it already.
    pub fn join(&mut self, terminal: TerminalId, member: Member) -> bool {
        let taken = self.members.contains_key(&terminal) || self.named(&member.name).is_some();
        if taken || self.members.len() >= MAX_MEMBERS {
            return false;
        }
        self.members.insert(terminal, member);
        true
    }

    /// A member left, was removed or its tab closed: its unread messages go with it.
    pub fn leave(&mut self, terminal: TerminalId) -> Vec<Do> {
        let waits = self.members.remove(&terminal).is_some_and(|m| m.line == Line::Queued);
        waits.then_some(Do::Withdraw { terminal }).into_iter().collect()
    }

    /// Message `seq` for one member.
    pub fn send(&mut self, to: TerminalId, seq: u64) -> Result<Vec<Do>, NotSent> {
        let m = self.members.get_mut(&to).ok_or(NotSent::Gone)?;
        if m.unread.len() >= MAX_UNREAD {
            return Err(NotSent::Full);
        }
        m.unread.push(seq);
        // Told of the ones before: this one is news again.
        let was_queued = m.line == Line::Queued;
        if m.line == Line::Typed {
            m.line = Line::None;
        }
        let unread = m.unread.len();
        if was_queued {
            return Ok(vec![Do::Tell { terminal: to, unread }]);
        }
        Ok(self.tell(to))
    }

    /// The member confirmed it printed these.
    pub fn read(&mut self, terminal: TerminalId, seqs: &[u64]) -> Vec<Do> {
        let Some(m) = self.members.get_mut(&terminal) else { return Vec::new() };
        m.unread.retain(|s| !seqs.contains(s));
        let left = m.unread.len();
        if left == 0 {
            m.asked = false;
        }
        match (m.line, left) {
            (Line::Queued, 0) => {
                m.line = Line::None;
                vec![Do::Withdraw { terminal }]
            }
            (Line::Queued, unread) => vec![Do::Tell { terminal, unread }],
            (Line::Typed | Line::None, _) => Vec::new(),
        }
    }

    /// The gate typed the member's line. At `limit` of them with nobody there, the room pauses.
    pub fn typed(&mut self, terminal: TerminalId, limit: Option<u32>) -> Vec<Do> {
        // A line the gate typed as it was being withdrawn counts all the same: the agent's turn was spent.
        self.typed = self.typed.saturating_add(1);
        if let Some(m) = self.members.get_mut(&terminal) {
            (m.line, m.asked) = (Line::Typed, false);
        }
        if self.paused.is_none() && limit.is_some_and(|l| self.typed >= l) {
            return self.pause(Paused::Limit);
        }
        Vec::new()
    }

    /// The gate dropped the member's line, not on the book's word (its queue was cleared, its adapter turned off):
    /// it is told of the next message, or when the person asks.
    pub fn dropped(&mut self, terminal: TerminalId) {
        if let Some(m) = self.members.get_mut(&terminal)
            && m.line == Line::Queued
        {
            (m.line, m.asked) = (Line::Typed, false);
        }
    }

    /// The person pressed Enter in a member's tab.
    pub fn person_acted(&mut self) {
        self.typed = 0;
    }

    /// Pauses; a room paused already keeps its first reason, but for the person's own.
    pub fn pause(&mut self, why: Paused) -> Vec<Do> {
        if self.paused.is_none() || why == Paused::Person {
            self.paused = Some(why);
        }
        let mut out = Vec::new();
        for (terminal, m) in &mut self.members {
            if m.line == Line::Queued {
                m.line = Line::None;
                out.push(Do::Withdraw { terminal: *terminal });
            }
        }
        out
    }

    /// The person resumed: the count starts again, and everyone with unread messages is told, also those told before.
    pub fn resume(&mut self) -> Vec<Do> {
        (self.paused, self.typed) = (None, 0);
        let all: Vec<TerminalId> = self.members.keys().copied().collect();
        for m in self.members.values_mut() {
            if m.line == Line::Typed {
                m.line = Line::None;
            }
        }
        all.into_iter().flat_map(|t| self.tell(t)).collect()
    }

    /// The person turned a member's automatic delivery on or off.
    pub fn set_auto(&mut self, terminal: TerminalId, on: bool) -> Vec<Do> {
        let Some(m) = self.members.get_mut(&terminal) else { return Vec::new() };
        m.auto = on;
        if on {
            return self.tell(terminal);
        }
        m.asked = false;
        if m.line == Line::Queued {
            m.line = Line::None;
            return vec![Do::Withdraw { terminal }];
        }
        Vec::new()
    }

    /// The person pressed Deliver now: the member is told again, whatever it was told before. Nothing in a paused room.
    pub fn deliver_now(&mut self, terminal: TerminalId) -> Vec<Do> {
        if self.paused.is_some() {
            return Vec::new();
        }
        let Some(m) = self.members.get_mut(&terminal) else { return Vec::new() };
        m.asked = !m.unread.is_empty();
        if m.line == Line::Typed {
            m.line = Line::None;
        }
        self.tell(terminal)
    }

    /// Queues the member's line when it should be told and none was asked for yet.
    fn tell(&mut self, terminal: TerminalId) -> Vec<Do> {
        let open = self.paused.is_none();
        let Some(m) = self.members.get_mut(&terminal) else { return Vec::new() };
        if !open || m.unread.is_empty() || !(m.auto || m.asked) || m.line != Line::None {
            return Vec::new();
        }
        m.line = Line::Queued;
        vec![Do::Tell { terminal, unread: m.unread.len() }]
    }
}

/// The one line typed into an agent. It carries nothing from the room.
pub fn line(unread: usize) -> String {
    let s = if unread == 1 { "" } else { "s" };
    format!("{unread} room message{s} waiting: run aloft room read")
}

#[cfg(test)]
#[path = "book_tests.rs"]
mod tests;
