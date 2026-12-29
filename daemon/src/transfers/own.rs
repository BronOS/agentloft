//! The bytes of a file a plugin keeps itself (ADR 0070), on their way between its backend and a window: in memory alone.

use std::sync::Weak;

use agentloft_protocol::{FileInfo, FileSaved, WireError};
use axum::body::Bytes;

use super::tokens::Held;
use crate::files::own::{self, Own};
use crate::state::State;

/// How many a connection may have waiting: each holds its bytes.
pub const READS: usize = 8;

/// Bytes that no log shows.
#[derive(Clone)]
pub struct Kept(pub Bytes);

impl std::fmt::Debug for Kept {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{} bytes", self.0.len())
    }
}

/// One read, for the pane as it was.
pub struct OwnReading {
    pub file: FileInfo,
    pub of: Kept,
}

/// One save, as `files.save` was asked for it.
pub struct OwnWriting {
    pub file: FileInfo,
    pub own: Own,
    pub base: Option<String>,
    /// Its number in `files.changed`.
    pub save: u32,
    pub state: Weak<State>,
}

/// Has the plugin keep the text that came for a token. `None`: the token is good for nothing any more.
pub async fn write(held: Held<OwnWriting>, text: &str) -> Option<Result<FileSaved, WireError>> {
    let OwnWriting { file, own, base, save, state } = held.of;
    let s = state.upgrade()?;
    if !s.transfers.shows(&held.outbox, &file) {
        return None;
    }
    let saved = own::write(&s, &file.project, &own, base.as_deref(), text).await;
    if saved.is_ok() {
        s.transfers.watching.says(&file, Some(save));
    }
    Some(saved)
}
