//! Services between plugins: calls, providers, events and watches. Not built yet: every method answers `unavailable`.

use agentloft_protocol::{
    HostServicesAvailable, HostServicesCall, HostServicesCollect, HostServicesEmit, HostServicesWatch,
};

use crate::router::Router;
use crate::state::State;

pub fn register(r: &mut Router<State>) {
    super::stub::<HostServicesCall>(r);
    super::stub::<HostServicesAvailable>(r);
    super::stub::<HostServicesCollect>(r);
    super::stub::<HostServicesEmit>(r);
    super::stub::<HostServicesWatch>(r);
}
