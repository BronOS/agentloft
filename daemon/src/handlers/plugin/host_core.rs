//! A backend's link: `host.ready`, answers to the daemon's calls, cancels, holds and watches.
//! Not built yet: every method answers `unavailable`.

use agentloft_protocol::{HostCancel, HostHold, HostReady, HostRelease, HostReply, HostUnwatch};

use crate::router::Router;
use crate::state::State;

pub fn register(r: &mut Router<State>) {
    super::stub::<HostReady>(r);
    super::stub::<HostReply>(r);
    super::stub::<HostCancel>(r);
    super::stub::<HostHold>(r);
    super::stub::<HostRelease>(r);
    super::stub::<HostUnwatch>(r);
}
