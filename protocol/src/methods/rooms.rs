//! `room.*`: agents that message each other and share documents (`docs/design/016-rooms`). A plugin makes a room;
//! agents join it, send and read; the person sees it all and alone pauses, resumes, removes and ends. An agent's
//! calls name no room and no member: both come from its own terminal.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::{Empty, PagePlace, ProjectId, TerminalId};
use crate::capability::Target;
use crate::plugin::{PluginId, RoomId};

/// Why a room is paused.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum RoomPause {
    /// The person paused it.
    Person,
    /// It told its members as often as the setting allows with no input from the person.
    Limit,
    /// The daemon restarted.
    Restart,
}

/// What keeps a member's unread messages waiting, besides its own turn or the person's text on its line (which the
/// tab's status says).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum RoomWait {
    /// It was told, and has not read them.
    Told,
    /// The person turned automatic delivery off.
    Off,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RoomMember {
    pub terminal: TerminalId,
    pub name: String,
    pub coordinator: bool,
    /// Messages it has not read.
    pub unread: u32,
    /// "Deliver automatically".
    pub auto: bool,
    /// Its tab was opened for the room, not brought in by an invite: ending the room may close it too.
    pub opened: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub wait: Option<RoomWait>,
}

/// A room as the owner's windows see it: never a message's text. A guest gets nothing about rooms.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RoomInfo {
    pub id: RoomId,
    pub project: ProjectId,
    pub title: String,
    /// The plugin that made it.
    pub plugin: PluginId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub paused: Option<RoomPause>,
    pub ended: bool,
    /// In the order they joined.
    pub members: Vec<RoomMember>,
    /// The number of its latest message: a window fetches those after the last it has.
    pub last: u32,
    /// Grows with each change to its documents.
    pub docs: u32,
}

/// Who a message is from or for.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum RoomParty {
    /// By the name it had; it may have left since.
    Member {
        name: String,
    },
    /// Every other member.
    All,
    Plugin,
    /// agentloft itself.
    System,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct RoomMessage {
    /// Its number in the room, from 1.
    pub seq: u32,
    pub from: RoomParty,
    pub to: RoomParty,
    pub text: String,
    /// Milliseconds since 1970.
    pub at: f64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct RoomDoc {
    pub path: String,
    pub bytes: u32,
}

// ---- the person's ------------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct RoomParams {
    pub room: RoomId,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct RoomMessagesParams {
    pub room: RoomId,
    /// Only messages numbered above this. Absent: the latest ones.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub after: Option<u32>,
    /// Only messages numbered below this, for scrolling back.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub before: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct RoomMessagesResult {
    /// Oldest first, at most 100.
    pub messages: Vec<RoomMessage>,
    /// There are more on the side asked for.
    pub more: bool,
}

method!(RoomMessages, "room.messages", "A room's messages, oldest first, at most 100 a call.", RoomRead,
    RoomMessagesParams => RoomMessagesResult, |p| Target::Room(p.room));

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct RoomDocsResult {
    pub docs: Vec<RoomDoc>,
}

method!(RoomDocs, "room.docs", "Every document of a room.", RoomRead,
    RoomParams => RoomDocsResult, |p| Target::Room(p.room));

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct RoomDocParams {
    pub room: RoomId,
    pub path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct RoomDocResult {
    pub text: String,
}

method!(RoomDocText, "room.doc", "One document of a room.", RoomRead,
    RoomDocParams => RoomDocResult, |p| Target::Room(p.room));

method!(RoomPauseNow, "room.pause", "Pause a room: its agents are not told of messages until it is resumed.",
    RoomManage, RoomParams => Empty, |p| Target::Room(p.room));

method!(RoomResume, "room.resume", "Resume a paused room, and tell everyone with unread messages.", RoomManage,
    RoomParams => Empty, |p| Target::Room(p.room));

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct RoomMemberParams {
    pub room: RoomId,
    pub terminal: TerminalId,
}

method!(RoomDeliver, "room.deliver", "Tell one member now that messages wait, whatever it was told before.",
    RoomManage, RoomMemberParams => Empty, |p| Target::Room(p.room));

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct RoomAutoParams {
    pub room: RoomId,
    pub terminal: TerminalId,
    pub on: bool,
}

method!(RoomAuto, "room.auto", "Turn a member's automatic delivery on or off.", RoomManage,
    RoomAutoParams => Empty, |p| Target::Room(p.room));

method!(RoomRemove, "room.remove", "Remove a member. Its tab stays; its unread messages are dropped.", RoomManage,
    RoomMemberParams => Empty, |p| Target::Room(p.room));

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct RoomEndParams {
    pub room: RoomId,
    /// Members whose tabs the caller closes next: they are not told that it ended.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[ts(optional, as = "Option<Vec<TerminalId>>")]
    pub closing: Vec<TerminalId>,
}

method!(RoomEnd, "room.end", "End a room and tell its members. Its messages and documents can still be read.", RoomManage,
    RoomEndParams => Empty, |p| Target::Room(p.room));

method!(RoomDelete, "room.delete", "Delete an ended room with its messages and documents.", RoomManage,
    RoomParams => Empty, |p| Target::Room(p.room));

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct RoomShowParams {
    pub room: RoomId,
    /// Absent: where it is, or the right panel.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub place: Option<PagePlace>,
}

method!(RoomShow, "room.show", "Show a room in the right panel, a tab or an overlay, or move it there.", RoomManage,
    RoomShowParams => Empty, |p| Target::Room(p.room));

method!(RoomHide, "room.hide", "Close a room's pane. The room goes on.", RoomManage,
    RoomParams => Empty, |p| Target::Room(p.room));

// ---- an agent's, about its own room (`aloft room`) ----------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct RoomStatusMember {
    pub name: String,
    pub coordinator: bool,
    pub unread: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct RoomStatusResult {
    pub title: String,
    pub you: String,
    pub paused: bool,
    pub members: Vec<RoomStatusMember>,
}

method!(RoomStatus, "room.status", "The caller's own room: its title, its members and what waits for each.", RoomUse,
    Empty => RoomStatusResult, |_p| Target::None);

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct RoomJoinParams {
    pub invite: String,
}

method!(RoomJoin, "room.join", "Join the room an invite names, as the member it names. An invite works once.",
    RoomUse, RoomJoinParams => RoomStatusResult, |_p| Target::None);

method!(RoomLeave, "room.leave", "Leave the caller's room. Its unread messages are dropped.", RoomUse,
    Empty => Empty, |_p| Target::None);

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct RoomSendParams {
    /// A member's name, or `all`.
    pub to: String,
    pub text: String,
}

/// What became of a message for one member.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum RoomSent {
    /// It waits for that member, who is told of it.
    Sent,
    /// It waits, and nobody tells the member: the room is paused, or its automatic delivery is off.
    Held,
    /// That member has too many unread messages: it was not sent to it.
    Full,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct RoomSentTo {
    pub name: String,
    pub sent: RoomSent,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct RoomSendResult {
    pub to: Vec<RoomSentTo>,
}

method!(RoomSend, "room.send", "Send a message to one member of the caller's room, or to every other one.", RoomUse,
    RoomSendParams => RoomSendResult, |_p| Target::None);

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct RoomReadResult {
    /// The messages, fenced, as `aloft room read` prints them. Empty: none wait.
    pub text: String,
    /// The room they are of, to confirm with: a number means nothing in another room.
    pub room: RoomId,
    /// The numbers to confirm once printed.
    pub seqs: Vec<u32>,
    /// How many more wait after these.
    pub left: u32,
}

method!(RoomRead, "room.read", "The caller's unread messages, fenced. They stay unread until confirmed.", RoomUse,
    Empty => RoomReadResult, |_p| Target::None);

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct RoomConfirmParams {
    pub room: RoomId,
    pub seqs: Vec<u32>,
}

method!(RoomConfirm, "room.confirm", "The caller printed these messages: they are read.", RoomUse,
    RoomConfirmParams => Empty, |_p| Target::None);

method!(RoomMyDocs, "room.myDocs", "The documents of the caller's room it may read.", RoomUse,
    Empty => RoomDocsResult, |_p| Target::None);

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct RoomGetParams {
    pub path: String,
}

method!(RoomGet, "room.get", "One document of the caller's room. One it may not read answers as a missing one.",
    RoomUse, RoomGetParams => RoomDocResult, |_p| Target::None);

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct RoomPutParams {
    pub path: String,
    pub text: String,
    /// Add to the end of the document instead of replacing it.
    #[serde(default)]
    #[ts(optional, as = "Option<bool>")]
    pub append: bool,
}

method!(RoomPut, "room.put", "Write a document of the caller's room, or add to its end.", RoomUse,
    RoomPutParams => Empty, |_p| Target::None);

// ---- events ------------------------------------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct RoomChangedData {
    pub room: RoomInfo,
}

event!(
    RoomChanged,
    "room.changed",
    "A room was made, or its members, messages, documents or pause changed.",
    RoomRead,
    RoomChangedData,
    |d| Target::Project(d.room.project.clone())
);

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct RoomDeletedData {
    pub project: ProjectId,
    pub room: RoomId,
}

event!(RoomDeleted, "room.deleted", "A room was deleted.", RoomRead, RoomDeletedData, |d| Target::Project(
    d.project.clone()
));
