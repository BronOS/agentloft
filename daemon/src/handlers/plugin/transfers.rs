//! A backend offering a download: the window of the person's click asks for it itself, as after a click of its own.

use agentloft_protocol::{Effect, HostTransfersOffer};

use crate::router::Router;
use crate::state::State;

pub fn register(r: &mut Router<State>) {
    r.add::<HostTransfersOffer>(|s, caller, p| {
        super::files::show(s, caller, p, |project, path| Effect::DownloadFile { project, path })
    });
}
