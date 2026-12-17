//! `frame.set` and `frame.press`: a terminal's header, its title and buttons. Whoever sets the buttons hears their
//! presses; the title is kept across a restart, the buttons go with the connection that set them.

use agentloft_protocol::{Empty, FramePress, FrameSet};

use crate::handlers::overlay::{FRAME_RATE, buttons_ok, frame_by, title_ok, within_rate};
use crate::ports::FrameChange;
use crate::router::Router;
use crate::state::State;

pub fn register(r: &mut Router<State>) {
    r.add::<FrameSet>(|state: &State, caller, p| {
        let title = title_ok(p.title)?;
        let buttons = buttons_ok(p.buttons)?;
        within_rate(&state.agent_rates, &caller.identity, "frame.set", FRAME_RATE, state.clock.now())?;
        let set_buttons = buttons.is_some();
        let change =
            FrameChange { title: title.map(|t| t.trim().to_string()), buttons, by: frame_by(&caller.identity) };
        state.records.set_frame(p.terminal, change)?;
        if set_buttons {
            state.set_setter(p.terminal, caller);
        }
        Ok(Empty {})
    });
    r.add::<FramePress>(|state: &State, _, p| {
        state.press(p.terminal, &p.button)?;
        Ok(Empty {})
    });
}
