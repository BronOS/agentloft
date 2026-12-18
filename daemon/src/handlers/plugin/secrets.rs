//! A plugin's secrets. Not built yet: every method answers `unavailable`.

use agentloft_protocol::{HostSecretsDelete, HostSecretsGet, HostSecretsSet};

use crate::router::Router;
use crate::state::State;

pub fn register(r: &mut Router<State>) {
    super::stub::<HostSecretsGet>(r);
    super::stub::<HostSecretsSet>(r);
    super::stub::<HostSecretsDelete>(r);
}
