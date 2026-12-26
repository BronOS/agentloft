//! Files' bytes over HTTP (ADRs 0014, 0058): a window asks for a token on its socket and fetches the bytes with it. Now
//! `GET /d/<token>`, for the files open in a project; saving, downloads and uploads come to the same routes.

use std::sync::Arc;

use agentloft_protocol::{Capability, Target, WireError};
use tokio::time::Instant;

use crate::auth::front_door::Place;
use crate::outbox::Outbox;
use crate::plugins::ports::Fence;
use crate::ports::FilePanes;
use crate::router::ConnectionId;

pub mod read;
pub mod tokens;

use read::Reading;
use tokens::{Held, Tokens};

pub struct Transfers {
    pub fence: Arc<dyn Fence>,
    panes: Arc<dyn FilePanes>,
    reads: Tokens<Reading>,
}

impl Transfers {
    pub fn new(fence: Arc<dyn Fence>, panes: Arc<dyn FilePanes>) -> Transfers {
        Transfers { fence, panes, reads: Tokens::default() }
    }

    /// A token for `reading`, for the caller on `connection`.
    pub fn offer(&self, connection: ConnectionId, outbox: &Outbox, reading: Reading) -> Result<String, WireError> {
        self.reads.mint(connection, outbox, reading, Instant::now())
    }

    /// Spends a token brought from `place`. Its holder must still be allowed to read the file, and the pane still show
    /// it: a pane that moved on takes its tokens with it.
    pub fn take(&self, token: &str, place: Place) -> Option<Held<Reading>> {
        let held = self.reads.take(token, place, Instant::now())?;
        let Reading { file, generation, .. } = held.of;
        let shown = self.panes.file(file).is_some_and(|f| f.generation == generation);
        (shown && held.outbox.may(Capability::FileUse, &Target::File(file))).then_some(held)
    }

    pub fn disconnected(&self, connection: ConnectionId) {
        self.reads.forget(connection);
    }
}
