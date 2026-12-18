//! A backend's view placements. Not built yet: every method answers `unavailable`.

use agentloft_protocol::{
    HostViewsClose, HostViewsList, HostViewsOpen, HostViewsPost, HostViewsRaise, HostViewsReveal, HostViewsSet,
    HostViewsWatch,
};

use crate::router::Router;
use crate::state::State;

pub fn register(r: &mut Router<State>) {
    super::stub::<HostViewsOpen>(r);
    super::stub::<HostViewsClose>(r);
    super::stub::<HostViewsRaise>(r);
    super::stub::<HostViewsReveal>(r);
    super::stub::<HostViewsSet>(r);
    super::stub::<HostViewsList>(r);
    super::stub::<HostViewsPost>(r);
    super::stub::<HostViewsWatch>(r);
}
