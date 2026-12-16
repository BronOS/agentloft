//! `settings.set`: one setting changed, every setting answered; `settings.changed` goes to every owner connection.
//! `system.fonts`: the monospace fonts the terminal font list offers.

mod fonts;

use agentloft_protocol::{SettingsSet, SystemFonts, SystemFontsResult};

use crate::router::{HandlerError, Router};
use crate::state::State;

pub fn register(r: &mut Router<State>) {
    r.add::<SettingsSet>(|state: &State, _, change| Ok::<_, HandlerError>(state.settings_store.set(change)?));
    r.add::<SystemFonts>(|_, _, _| Ok(SystemFontsResult { families: fonts::families() }));
    // The daemon builds its router at start: the font list is read then, off the connections. Tests read only the
    // fixture folders they make.
    #[cfg(not(test))]
    fonts::warm();
}

#[cfg(test)]
mod tests {
    use agentloft_protocol::ErrorCode;
    use serde_json::json;

    use crate::outbox::{Limits, Outbox};
    use crate::router::{Caller, ConnectionId};
    use crate::state::{fake_state, guest};
    use crate::terminal::fake::FakeScript;

    /// The font list is the owner's: a guest is refused before any folder is read.
    #[tokio::test]
    async fn a_guest_is_refused_the_font_list() {
        let (s, _) = fake_state(&["p1"], FakeScript::default());
        let who = guest(1);
        let c = Caller::new(who.clone(), ConnectionId(1), Outbox::new(who, s.clone(), Limits::default()));
        let err = crate::router().dispatch(&s, &c, "system.fonts", json!({})).unwrap_err();
        assert_eq!(err.code, ErrorCode::Refused);
    }
}
