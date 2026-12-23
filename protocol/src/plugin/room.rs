//! `host.rooms.*`: a plugin's rooms. Each call reaches the plugin's own rooms only; another's is not there. Pausing,
//! resuming and removing a member are the person's alone.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::{HostTerminalsOpenResult, RoomId, TerminalPlace};
use crate::capability::Target;
use crate::methods::{
    AgentId, Empty, ProjectId, RoomDocParams, RoomDocResult, RoomDocsResult, RoomInfo, RoomMessagesParams,
    RoomMessagesResult, RoomParams, RoomSendResult,
};

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct HostRoomsCreateParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub project: Option<ProjectId>,
    /// One line of plain text, at most 80 characters.
    pub title: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct HostRoomsCreateResult {
    pub room: RoomId,
}

method!(HostRoomsCreate, "host.rooms.create", "Make a room in a project. Nobody is in it yet.", HostRooms,
    HostRoomsCreateParams => HostRoomsCreateResult, |p| super::project_target(&p.project));

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct HostRoomsListParams {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub project: Option<ProjectId>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct HostRoomsListResult {
    pub rooms: Vec<RoomInfo>,
}

method!(HostRoomsList, "host.rooms.list", "The plugin's own rooms, ended ones included.", HostRooms,
    HostRoomsListParams => HostRoomsListResult, |p| super::project_target(&p.project));

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct HostRoomsOpenParams {
    pub room: RoomId,
    pub agent: AgentId,
    /// The member's name, and the agent's.
    pub name: String,
    #[serde(default)]
    #[ts(optional, as = "Option<bool>")]
    pub coordinator: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub place: Option<TerminalPlace>,
}

method!(HostRoomsOpen, "host.rooms.open", "Start an agent as a member of a room. Also needs `agents.open`.", HostRooms,
    HostRoomsOpenParams => HostTerminalsOpenResult, |p| Target::Room(p.room));

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct HostRoomsInviteParams {
    pub room: RoomId,
    /// The name the member will have.
    pub name: String,
    #[serde(default)]
    #[ts(optional, as = "Option<bool>")]
    pub coordinator: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct HostRoomsInviteResult {
    /// What `aloft room join` takes: once, within ten minutes, in the tab that joins.
    pub invite: String,
}

method!(HostRoomsInvite, "host.rooms.invite", "An invite for an agent that runs already: it joins by itself.",
    HostRooms, HostRoomsInviteParams => HostRoomsInviteResult, |p| Target::Room(p.room));

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct HostRoomsSendParams {
    pub room: RoomId,
    /// A member's name, or `all`.
    pub to: String,
    pub text: String,
}

method!(HostRoomsSend, "host.rooms.send", "Send a message as the plugin.", HostRooms,
    HostRoomsSendParams => RoomSendResult, |p| Target::Room(p.room));

method!(HostRoomsLog, "host.rooms.log", "A room's messages, oldest first, at most 100 a call.", HostRooms,
    RoomMessagesParams => RoomMessagesResult, |p| Target::Room(p.room));

method!(HostRoomsDocs, "host.rooms.docs", "Every document of a room.", HostRooms,
    RoomParams => RoomDocsResult, |p| Target::Room(p.room));

method!(HostRoomsDoc, "host.rooms.doc", "One document of a room.", HostRooms,
    RoomDocParams => RoomDocResult, |p| Target::Room(p.room));

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct HostRoomsPutDocParams {
    pub room: RoomId,
    /// Under `shared/`: a member's own area is that member's.
    pub path: String,
    pub text: String,
}

method!(HostRoomsPutDoc, "host.rooms.putDoc", "Write a shared document of a room.", HostRooms,
    HostRoomsPutDocParams => Empty, |p| Target::Room(p.room));

method!(HostRoomsEnd, "host.rooms.end", "End a room. It can still be read.", HostRooms,
    RoomParams => Empty, |p| Target::Room(p.room));

method!(HostRoomsDelete, "host.rooms.delete", "Delete an ended room with its messages and documents.", HostRooms,
    RoomParams => Empty, |p| Target::Room(p.room));
