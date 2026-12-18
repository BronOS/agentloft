//! A client's side of a view's placement: attach, the channel, close.
//! Not built yet: every method answers `unavailable`.

use agentloft_protocol::{
    ViewActCall, ViewAnswerClose, ViewAttach, ViewClose, ViewDetach, ViewDirty, ViewLeft, ViewPost, ViewShownSet,
};

use crate::router::Router;
use crate::state::State;

pub fn register(r: &mut Router<State>) {
    super::stub::<ViewAttach>(r);
    super::stub::<ViewDetach>(r);
    super::stub::<ViewLeft>(r);
    super::stub::<ViewShownSet>(r);
    super::stub::<ViewPost>(r);
    super::stub::<ViewDirty>(r);
    super::stub::<ViewActCall>(r);
    super::stub::<ViewAnswerClose>(r);
    super::stub::<ViewClose>(r);
}
