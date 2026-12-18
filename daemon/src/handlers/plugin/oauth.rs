//! Signing the person in at a provider for a plugin. Not built yet: every method answers `unavailable`.

use agentloft_protocol::{HostOAuthAuthorize, HostOAuthForget, HostOAuthRefresh};

use crate::router::Router;
use crate::state::State;

pub fn register(r: &mut Router<State>) {
    super::stub::<HostOAuthAuthorize>(r);
    super::stub::<HostOAuthRefresh>(r);
    super::stub::<HostOAuthForget>(r);
}
