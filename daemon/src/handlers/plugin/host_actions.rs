//! A backend's actions' state. Not built yet: every method answers `unavailable`.

use agentloft_protocol::{HostActionsUpdate, HostActionsWatch};

use crate::router::Router;
use crate::state::State;

pub fn register(r: &mut Router<State>) {
    super::stub::<HostActionsUpdate>(r);
    super::stub::<HostActionsWatch>(r);
}
