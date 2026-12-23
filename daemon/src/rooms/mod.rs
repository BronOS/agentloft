//! Rooms: agents that message each other and share documents (`docs/design/016-rooms`). The rules live here as pure
//! code, with no clock, store or terminal: `book` decides who is told that messages wait and when a room pauses,
//! `fence` prints messages so no text can pass for the person's or for another member's, `names` checks what a room,
//! a member and a document may be called. `desk` joins them to the send gate, and holds the invites and send rates.

pub mod book;
pub mod desk;
pub mod fence;
pub mod names;
