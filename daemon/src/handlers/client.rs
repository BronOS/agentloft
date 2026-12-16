//! `client.*`: what a client reports about itself (its terminal colours, for answering programs' colour queries).

use agentloft_protocol::{ClientAppearance, Empty};

use crate::router::{HandlerError, Router};
use crate::state::State;
use crate::terminal::queries::Colours;

pub fn register(r: &mut Router<State>) {
    r.add::<ClientAppearance>(|state: &State, caller, p| {
        let colours = Colours::parse(&p.term_fg, &p.term_bg, &p.cursor)
            .ok_or_else(|| HandlerError::bad_params("colours are #rrggbb"))?;
        state.set_appearance(caller.connection, colours);
        Ok(Empty {})
    });
}
