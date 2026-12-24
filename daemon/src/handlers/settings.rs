//! `settings.set`: one setting changed, every setting answered; `settings.changed` goes to every owner connection.
//! `system.fonts`: the monospace fonts the terminal font list offers.

mod fonts;

use agentloft_protocol::{SettingChange, SettingsSet, SystemFonts, SystemFontsResult};

use crate::access::Identity;
use crate::router::{HandlerError, Router};
use crate::state::State;

pub fn register(r: &mut Router<State>) {
    r.add::<SettingsSet>(|state: &State, caller, change| {
        // The rooms' brake is the person's, as Pause is: a program an agent left at a shell must not loosen it.
        if matches!(change, SettingChange::RoomPauseAfter(_)) && !matches!(caller.identity, Identity::Owner { .. }) {
            return Err(HandlerError::refused::<SettingsSet>());
        }
        Ok(state.settings_store.set(change)?)
    });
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

    use crate::access::Identity;
    use crate::outbox::{Limits, Outbox};
    use crate::router::{Caller, ConnectionId};
    use crate::state::{fake_state, guest};
    use crate::terminal::fake::FakeScript;

    /// A shell may change other settings, but not when rooms pause.
    #[tokio::test]
    async fn only_a_window_changes_when_rooms_pause() {
        let (s, _) = fake_state(&["p1"], FakeScript::default());
        let set = |who: Identity, params| {
            let c = Caller::new(who.clone(), ConnectionId(1), Outbox::new(who, s.clone(), Limits::default()));
            crate::router().dispatch(&s, &c, "settings.set", params).map(|_| ()).map_err(|e| e.code)
        };
        let never = json!({"key": "roomPauseAfter", "value": null});
        assert_eq!(set(Identity::LocalShell, never.clone()), Err(ErrorCode::Refused));
        assert_eq!(set(Identity::LocalShell, json!({"key": "switchToOpened", "value": false})), Ok(()));
        assert_eq!(set(crate::state::owner(), never), Ok(()));
    }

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
