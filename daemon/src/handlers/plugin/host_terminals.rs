//! Terminals a backend opens, lists and reveals. Not built yet: every method answers `unavailable`.

use agentloft_protocol::{
    HostTerminalsClose, HostTerminalsList, HostTerminalsOpen, HostTerminalsReveal, HostTerminalsWatch,
};

use crate::router::Router;
use crate::state::State;

pub fn register(r: &mut Router<State>) {
    super::stub::<HostTerminalsOpen>(r);
    super::stub::<HostTerminalsClose>(r);
    super::stub::<HostTerminalsList>(r);
    super::stub::<HostTerminalsWatch>(r);
    super::stub::<HostTerminalsReveal>(r);
}
