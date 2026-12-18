//! Bytes kept as blobs. Not built yet: every method answers `unavailable`.

use agentloft_protocol::{HostBlobsGet, HostBlobsPut};

use crate::router::Router;
use crate::state::State;

pub fn register(r: &mut Router<State>) {
    super::stub::<HostBlobsPut>(r);
    super::stub::<HostBlobsGet>(r);
}
