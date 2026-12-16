//! `settings.set`: one setting changed, every setting answered; `settings.changed` goes to every owner connection.

use agentloft_protocol::SettingsSet;

use crate::router::{HandlerError, Router};
use crate::state::State;

pub fn register(r: &mut Router<State>) {
    r.add::<SettingsSet>(|state: &State, _, change| Ok::<_, HandlerError>(state.settings_store.set(change)?));
}
