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
        let change =
            FrameChange { title: title.map(|t| t.trim().to_string()), buttons, by: frame_by(&caller.identity) };
        state.set_frame(p.terminal, change, caller)?;
        Ok(Empty {})
    });
    r.add::<FramePress>(|state: &State, _, p| {
        state.press(p.terminal, &p.button)?;
        Ok(Empty {})
    });
}

#[cfg(test)]
mod tests {
    use std::sync::{Arc, Mutex, mpsc};
    use std::time::Duration;

    use agentloft_protocol::TerminalId;
    use serde_json::{Value, json};

    use crate::ports::fake::MemModel;
    use crate::ports::{
        Created, DomainError, FrameChange, LayoutError, NewTerminal, Records, TerminalChange, TerminalRecord,
    };
    use crate::server::Connections;
    use crate::state::{Fake, fake_with, owner};
    use crate::terminal::fake::FakeScript;
    use crate::viewers::testing::{Conn, Got};

    /// A call to stop, and its two channels: the call says it is inside on the first, and waits for the second.
    type Held = (&'static str, mpsc::Sender<()>, mpsc::Receiver<()>);

    /// The model's records, where the test can stop one call midway: `set_frame` after its write, `clear_buttons`
    /// before it.
    struct Gate {
        inner: Arc<MemModel>,
        hold: Mutex<Option<Held>>,
    }

    impl Gate {
        /// The next `call` says it is inside on the first channel and waits for the second.
        fn hold(&self, call: &'static str) -> (mpsc::Receiver<()>, mpsc::Sender<()>) {
            let (inside_tx, inside) = mpsc::channel();
            let (go, go_rx) = mpsc::channel();
            *self.hold.lock().unwrap() = Some((call, inside_tx, go_rx));
            (inside, go)
        }

        fn stop(&self, call: &str) {
            let held = {
                let mut hold = self.hold.lock().unwrap();
                if hold.as_ref().is_some_and(|(c, _, _)| *c == call) { hold.take() } else { None }
            };
            if let Some((_, inside, go)) = held {
                inside.send(()).unwrap();
                go.recv().unwrap();
            }
        }
    }

    impl Records for Gate {
        fn create_terminal(&self, new: NewTerminal) -> Result<Created, LayoutError> {
            self.inner.create_terminal(new)
        }
        fn set_frame(&self, id: TerminalId, change: FrameChange) -> Result<(), DomainError> {
            let out = self.inner.set_frame(id, change);
            self.stop("set_frame");
            out
        }
        fn clear_buttons(&self, ids: &[TerminalId]) {
            self.stop("clear_buttons");
            self.inner.clear_buttons(ids)
        }
        fn opened(&self, id: TerminalId) {
            self.inner.opened(id)
        }
        fn update_terminal(&self, id: TerminalId, change: TerminalChange) -> Result<TerminalRecord, DomainError> {
            self.inner.update_terminal(id, change)
        }
        fn remove_terminal(&self, id: TerminalId) -> Result<(), DomainError> {
            self.inner.remove_terminal(id)
        }
        fn delete_terminal(&self, id: TerminalId) -> Result<(), DomainError> {
            self.inner.delete_terminal(id)
        }
        fn forget_terminal(&self, id: TerminalId) {
            self.inner.forget_terminal(id)
        }
        fn changed(&self, id: TerminalId) {
            self.inner.changed(id)
        }
        fn set_program_title(&self, id: TerminalId, title: String) {
            self.inner.set_program_title(id, title)
        }
        fn clear_program_title(&self, id: TerminalId) {
            self.inner.clear_program_title(id)
        }
    }

    /// A daemon whose records go through a [`Gate`], with one shell tab open.
    fn gated() -> (Fake, Arc<Gate>, TerminalId) {
        let gate = Arc::new(Gate { inner: Arc::default(), hold: Mutex::default() });
        let g = gate.clone();
        let f = fake_with(&["p1"], FakeScript::default(), move |ports, _| {
            g.inner.seed_project("p1", "p1", "/".into());
            ports.model = g.inner.clone();
            ports.records = g;
        });
        gate.inner.wire(f.fanout.clone(), f.state.live_status());
        let me = Conn::new(&f.state, owner(), 1);
        let open = json!({"project": "p1", "launch": {"kind": "shell"}, "cols": 80, "rows": 24});
        let opened = me.call(&crate::router(), &f.state, "terminal.open", open).unwrap();
        let id = TerminalId(opened["terminal"].as_u64().unwrap() as u32);
        (f, gate, id)
    }

    fn set_button(f: &Fake, c: &Conn, id: TerminalId, button: &str) {
        let buttons = json!([{"id": button, "label": button}]);
        c.call(&crate::router(), &f.state, "frame.set", json!({"terminal": id.0, "buttons": buttons})).unwrap();
    }

    /// While `first` is held inside the gate, `second` runs; it may overtake `first` only if nothing makes it wait.
    /// The wait is bounded: with a lock between them, `second` finishes after `first` is let go.
    fn overtake(gate: &Gate, call: &'static str, first: impl FnOnce() + Send, second: impl FnOnce() + Send) {
        let (inside, go) = gate.hold(call);
        std::thread::scope(|s| {
            let a = s.spawn(first);
            inside.recv().unwrap();
            let (done, finished) = mpsc::channel();
            let b = s.spawn(move || {
                second();
                let _ = done.send(());
            });
            let _ = finished.recv_timeout(Duration::from_millis(300));
            go.send(()).unwrap();
            a.join().unwrap();
            b.join().unwrap();
        });
    }

    fn shown(f: &Fake, id: TerminalId) -> Vec<String> {
        f.state
            .tab(id)
            .and_then(|t| t.frame)
            .map(|fr| fr.buttons.into_iter().map(|b| b.id).collect())
            .unwrap_or_default()
    }

    fn pressed(g: Option<Got>) -> Option<Value> {
        match g {
            Some(Got::Event { topic, data, .. }) if topic == "frame.event" => Some(data["what"].clone()),
            _ => None,
        }
    }

    /// Two connections set a frame's buttons at once: whichever buttons show, their setter hears the press.
    #[tokio::test]
    async fn buttons_and_their_listener_change_together() {
        let (f, gate, id) = gated();
        let (mut a, mut b) = (Conn::new(&f.state, owner(), 2), Conn::new(&f.state, owner(), 3));
        overtake(&gate, "set_frame", || set_button(&f, &a, id, "a"), || set_button(&f, &b, id, "b"));
        let shown = shown(&f, id);
        assert_eq!(shown.len(), 1, "one setter's buttons: {shown:?}");
        let me = Conn::new(&f.state, owner(), 4);
        me.call(&crate::router(), &f.state, "frame.press", json!({"terminal": id.0, "button": shown[0]})).unwrap();
        let (hearer, other) = if shown[0] == "a" { (&mut a, &mut b) } else { (&mut b, &mut a) };
        let what = pressed(other.within(100).await);
        assert_eq!(what, None, "the press of {} went to the other connection", shown[0]);
        assert_eq!(pressed(hearer.within(1000).await), Some(json!({"kind": "pressed", "button": shown[0]})));
    }

    /// A listener leaves just as another connection sets the buttons: the new buttons stay, and their setter hears
    /// them.
    #[tokio::test]
    async fn a_leaving_listener_takes_only_its_own_buttons() {
        let (f, gate, id) = gated();
        let (a, mut b) = (Conn::new(&f.state, owner(), 2), Conn::new(&f.state, owner(), 3));
        set_button(&f, &a, id, "a");
        overtake(&gate, "clear_buttons", || f.state.disconnected(a.id()), || set_button(&f, &b, id, "b"));
        assert_eq!(shown(&f, id), ["b"], "the new buttons stay");
        let me = Conn::new(&f.state, owner(), 4);
        me.call(&crate::router(), &f.state, "frame.press", json!({"terminal": id.0, "button": "b"})).unwrap();
        assert_eq!(pressed(b.within(1000).await), Some(json!({"kind": "pressed", "button": "b"})));
    }
}
