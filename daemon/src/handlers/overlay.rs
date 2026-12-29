//! `overlay.open` and `overlay.close`: programs over a project's windows, on top of its stack of overlays. Also what
//! `frame.*` shares with them: a frame's limits, who opened it, and an agent's rate.

use std::collections::HashMap;
use std::sync::Mutex;

use agentloft_protocol::{
    Button, ErrorCode, FrameBy, Launch, Opener, OverlayClose, OverlayOpen, OverlayOpenResult, TerminalId, WireError,
};

use crate::access::Identity;
use crate::layout::Place;
use crate::ports::{At, FrameChange, Time};
use crate::router::{HandlerError, Router};
use crate::state::{Open, State};

/// A frame's title, at most, in characters.
pub const MAX_TITLE: usize = 80;
/// A frame's buttons, at most.
pub const MAX_BUTTONS: usize = 4;
/// A button's label, at most, in characters.
pub const MAX_LABEL: usize = 40;
/// A button's id, at most, in characters.
pub const MAX_BUTTON_ID: usize = 40;
/// An overlay's size, percent of the window.
pub const SIZES: std::ops::RangeInclusive<u8> = 40..=100;

/// How often an agent may call a method: `burst` at once, then one more each `every_ms`.
#[derive(Debug, Clone, Copy)]
pub struct Rate {
    pub burst: u32,
    pub every_ms: i64,
}

/// `overlay.open` from an agent: 4, then one per 2 s.
pub const OPEN_RATE: Rate = Rate { burst: 4, every_ms: 2000 };
/// `frame.set` from an agent: 10, then 5 a second.
pub const FRAME_RATE: Rate = Rate { burst: 10, every_ms: 200 };

/// One agent's calls of one method: the calls it has left, and when the last one was earned.
#[derive(Debug, Clone)]
pub struct Bucket {
    left: u32,
    at: i64,
}

impl Bucket {
    fn full(rate: Rate, now: Time) -> Bucket {
        Bucket { left: rate.burst, at: now.0 }
    }

    /// Takes a call at `now`, or answers how many milliseconds until one is earned.
    fn take(&mut self, rate: Rate, now: Time) -> Result<(), u32> {
        let earned = (now.0 - self.at).max(0) / rate.every_ms;
        if earned > 0 {
            self.left = (i64::from(self.left) + earned).min(i64::from(rate.burst)) as u32;
            self.at = if self.left == rate.burst { now.0 } else { self.at + earned * rate.every_ms };
        }
        if self.left == 0 {
            return Err((rate.every_ms - (now.0 - self.at)).clamp(1, rate.every_ms) as u32);
        }
        self.left -= 1;
        Ok(())
    }
}

/// Rates per calling terminal and method.
pub type Rates = Mutex<HashMap<(TerminalId, &'static str), Bucket>>;

/// An agent's call of `method` at `now`, within `rate`; a person and the shell are never limited.
pub fn within_rate(
    rates: &Rates,
    who: &Identity,
    method: &'static str,
    rate: Rate,
    now: Time,
) -> Result<(), HandlerError> {
    let Identity::Agent { terminal } = who else { return Ok(()) };
    let mut rates = rates.lock().expect("rates lock");
    let bucket = rates.entry((*terminal, method)).or_insert_with(|| Bucket::full(rate, now));
    bucket.take(rate, now).map_err(|retry_ms| {
        let mut e = WireError::new(ErrorCode::Limited, format!("too many {method} calls, retry in {retry_ms} ms"));
        e.retry_ms = Some(retry_ms);
        HandlerError::from(e)
    })
}

/// Who opens an overlay, for its caps and its frame.
pub fn opener(who: &Identity, connection: crate::router::ConnectionId) -> Opener {
    match who {
        Identity::Agent { terminal } => Opener::Agent { terminal: *terminal },
        Identity::LocalShell => Opener::Shell,
        // A plugin never reaches the overlay methods (the router's rule).
        Identity::Owner { .. } | Identity::Guest { .. } | Identity::Plugin { .. } | Identity::PluginChild { .. } => {
            Opener::Client { connection: connection.0 }
        }
    }
}

/// Who sets a frame.
pub fn frame_by(who: &Identity) -> FrameBy {
    match who {
        Identity::Agent { terminal } => FrameBy::Agent { terminal: *terminal },
        Identity::LocalShell => FrameBy::Shell,
        Identity::Owner { .. } | Identity::Guest { .. } | Identity::Plugin { .. } | Identity::PluginChild { .. } => {
            FrameBy::Person
        }
    }
}

/// A frame's title, cleaned and within [`MAX_TITLE`].
pub fn title_ok(title: Option<String>) -> Result<Option<String>, HandlerError> {
    let Some(title) = title else { return Ok(None) };
    let title = crate::label::clean(&title);
    if title.chars().count() > MAX_TITLE {
        return Err(HandlerError::bad_params(format!("a frame's title is at most {MAX_TITLE} characters")));
    }
    Ok(Some(title))
}

/// A frame's buttons, labels cleaned, within the limits: at most [`MAX_BUTTONS`], labels of 1 to [`MAX_LABEL`]
/// characters, ids of `[A-Za-z0-9._-]` 1 to [`MAX_BUTTON_ID`] long and unique.
pub fn buttons_ok(buttons: Option<Vec<Button>>) -> Result<Option<Vec<Button>>, HandlerError> {
    let Some(buttons) = buttons else { return Ok(None) };
    if buttons.len() > MAX_BUTTONS {
        return Err(HandlerError::bad_params(format!("a frame has at most {MAX_BUTTONS} buttons")));
    }
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::with_capacity(buttons.len());
    for mut b in buttons {
        let id_ok = (1..=MAX_BUTTON_ID).contains(&b.id.len())
            && b.id.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'));
        if !id_ok {
            return Err(HandlerError::bad_params(format!(
                "a button's id is 1 to {MAX_BUTTON_ID} of A-Z, a-z, 0-9, '.', '_' and '-'"
            )));
        }
        if !seen.insert(b.id.clone()) {
            return Err(HandlerError::bad_params(format!("two buttons are called {}", b.id)));
        }
        b.label = crate::label::clean(&b.label);
        if !(1..=MAX_LABEL).contains(&b.label.chars().count()) {
            return Err(HandlerError::bad_params(format!("a button's label is 1 to {MAX_LABEL} characters")));
        }
        out.push(b);
    }
    Ok(Some(out))
}

/// A command's argv names a program, and a line has one.
pub fn launch_ok(launch: &Launch) -> Result<(), HandlerError> {
    if let Launch::Command { argv } = launch
        && argv.first().is_none_or(|program| program.is_empty())
    {
        return Err(HandlerError::bad_params("a command's argv names a program"));
    }
    if let Launch::Line { line } = launch
        && !crate::shell_line::ok(line)
    {
        return Err(HandlerError::bad_params("a line is one line of 1 to 4096 characters"));
    }
    Ok(())
}

pub fn register(r: &mut Router<State>) {
    r.add::<OverlayOpen>(|state: &State, caller, p| {
        if let Some(size) = p.size
            && !SIZES.contains(&size)
        {
            return Err(HandlerError::bad_params(format!("an overlay's size is 40 to 100, not {size}")));
        }
        launch_ok(&p.launch)?;
        let title = title_ok(p.title)?;
        let buttons = buttons_ok(p.buttons)?;
        let viewport = match (p.cols, p.rows) {
            (Some(cols), Some(rows)) => Some(crate::handlers::terminal::size(cols, rows)?),
            (None, None) => None,
            _ => return Err(HandlerError::bad_params("cols and rows go together")),
        };
        within_rate(&state.agent_rates, &caller.identity, "overlay.open", OPEN_RATE, state.clock.now())?;
        let open = Open {
            project: p.project,
            launch: p.launch,
            title: None,
            frame_title: title,
            at: At::Overlay { size: p.size, opener: opener(&caller.identity, caller.connection) },
            entry: None,
            // Without a size (a command line has no screen), the first owner that looks at it sizes it.
            size: viewport,
            colours: state.appearance(caller.connection).unwrap_or_default(),
            cwd: None,
            file: None,
            name: None,
            mode: None,
        };
        let (terminal, _) = state.open_at(caller, open)?;
        // Its opener hears its end, and the presses of buttons it sets.
        state.hear_opened(terminal, caller);
        if let Some(buttons) = buttons {
            let change = FrameChange { title: None, buttons: Some(buttons), by: frame_by(&caller.identity) };
            state.set_frame(terminal, change, caller)?;
        }
        Ok(OverlayOpenResult { terminal })
    });
    r.add::<OverlayClose>(|state: &State, _, p| {
        let project = state.tab(p.terminal).ok_or_else(|| HandlerError::failed("terminal closed"))?.project;
        let place = state.layouts.layout(&project).and_then(|(_, l)| crate::layout::place_of(&l, p.terminal));
        if place != Some(Place::Overlay) {
            return Err(HandlerError::failed("not an overlay"));
        }
        state.close(p.terminal)?;
        Ok(agentloft_protocol::Empty {})
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(ms: i64) -> Time {
        Time(ms)
    }

    #[test]
    fn an_agent_cannot_flood() {
        let rates = Rates::default();
        let agent = Identity::Agent { terminal: TerminalId(7) };
        let person = crate::state::owner();
        let open = |who: &Identity, ms| within_rate(&rates, who, "overlay.open", OPEN_RATE, at(ms));
        for _ in 0..4 {
            assert!(open(&agent, 0).is_ok());
        }
        let refused = open(&agent, 500).unwrap_err().0;
        assert_eq!(refused.code, ErrorCode::Limited);
        assert_eq!(refused.retry_ms, Some(1500), "one more is earned at 2 s");
        assert!(open(&agent, 2000).is_ok(), "one per 2 s");
        assert!(open(&agent, 2100).is_err());
        for _ in 0..20 {
            assert!(open(&person, 0).is_ok(), "a person is not limited");
        }
        let shell = Identity::LocalShell;
        assert!((0..20).all(|_| open(&shell, 0).is_ok()), "nor is the shell");
        // Another terminal has its own bucket; so has frame.set.
        assert!(open(&Identity::Agent { terminal: TerminalId(8) }, 2100).is_ok());
        let set = |ms| within_rate(&rates, &agent, "frame.set", FRAME_RATE, at(ms));
        assert!((0..10).all(|_| set(0).is_ok()));
        assert_eq!(set(0).unwrap_err().0.retry_ms, Some(200));
        assert!(set(1000).is_ok() && set(1000).is_ok() && set(1000).is_ok() && set(1000).is_ok() && set(1000).is_ok());
        assert!(set(1000).is_err(), "5 a second");
        // A long rest refills to the burst, never past it.
        assert!((0..10).all(|_| set(60_000).is_ok()));
        assert!(set(60_000).is_err());
    }

    /// Two overlays an agent opened are all it may have; the third names the cap and starts nothing. The grant rule
    /// refuses an agent `overlay.open` for now, so this opens as the handler would, past the router.
    #[tokio::test]
    async fn an_agents_third_overlay_names_its_cap() {
        use crate::state::{fake_state, owner};
        use crate::terminal::fake::FakeScript;
        use crate::viewers::testing::Conn;
        use agentloft_protocol::{LayoutRefusal, ProjectId};

        let (state, log) = fake_state(&["p1"], FakeScript::default());
        let me = Conn::new(&state, owner(), 1);
        let agent = Conn::new(&state, Identity::Agent { terminal: TerminalId(1) }, 2);
        let open = |c: &Conn| {
            let open = Open {
                project: ProjectId("p1".into()),
                launch: Launch::Command { argv: vec!["cat".into()] },
                title: None,
                frame_title: None,
                at: At::Overlay { size: None, opener: opener(&c.caller.identity, c.caller.connection) },
                entry: None,
                size: None,
                colours: Default::default(),
                cwd: None,
                file: None,
                name: None,
                mode: None,
            };
            state.open_at(&c.caller, open)
        };
        for n in 0..2 {
            open(&agent).unwrap_or_else(|e| panic!("overlay {n}: {e:?}"));
        }
        let spawned = log.spawns().len();
        let third = open(&agent).unwrap_err().0;
        assert_eq!(third.code, ErrorCode::Failed);
        assert_eq!(third.refusal, Some(LayoutRefusal::Full { cap: crate::layout::MAX_AGENT_OVERLAYS }));
        assert_eq!(log.spawns().len(), spawned, "nothing started for it");
        assert!(open(&me).is_ok(), "a person's are not counted with the agent's");
    }

    /// An overlay opened with a size starts at it, and keeps it when an owner attaches; cols without rows is refused.
    #[tokio::test]
    async fn an_overlay_opened_with_a_size_starts_at_it() {
        use crate::state::{fake_state, owner};
        use crate::terminal::fake::FakeScript;
        use crate::viewers::testing::Conn;
        use serde_json::json;

        let (state, _log) = fake_state(&["p1"], FakeScript::default());
        let r = crate::router();
        let shell = Conn::new(&state, Identity::LocalShell, 1);
        let open = |extra: serde_json::Value| {
            let mut params = json!({"project": "p1", "launch": {"kind": "command", "argv": ["cat"]}});
            params.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
            shell.call(&r, &state, "overlay.open", params)
        };
        let opened = open(json!({"cols": 100, "rows": 30})).unwrap();
        let id = TerminalId(opened["terminal"].as_u64().unwrap() as u32);
        assert_eq!(state.terminal(id).unwrap().terminal.size(), (100, 30));
        let me = Conn::new(&state, owner(), 2);
        me.call(&r, &state, "terminal.attach", json!({"terminal": id.0, "cols": 120, "rows": 40})).unwrap();
        assert_eq!(state.terminal(id).unwrap().terminal.size(), (100, 30), "not waiting for a viewport");
        assert_eq!(open(json!({"cols": 100})).unwrap_err().code, ErrorCode::BadParams);
        assert_eq!(open(json!({"cols": 0, "rows": 30})).unwrap_err().code, ErrorCode::BadParams);
    }

    /// An overlay opened with no screen takes the first owner's viewport: not a guest's, not the second owner's.
    #[tokio::test]
    async fn the_first_owner_sizes_a_command_line_overlay() {
        use crate::state::{fake_state, guest, owner};
        use crate::terminal::fake::FakeScript;
        use crate::viewers::testing::Conn;
        use serde_json::json;

        let (state, _log) = fake_state(&["p1"], FakeScript::default());
        let r = crate::router();
        let shell = Conn::new(&state, Identity::LocalShell, 1);
        let launch = json!({"kind": "command", "argv": ["cat"]});
        let opened = shell.call(&r, &state, "overlay.open", json!({"project": "p1", "launch": launch})).unwrap();
        let id = TerminalId(opened["terminal"].as_u64().unwrap() as u32);
        let size = || state.terminal(id).unwrap().terminal.size();
        assert_eq!(size(), crate::state::RESTORED_SIZE);
        let attach = |c: &Conn, cols: u16, rows: u16| {
            c.call(&r, &state, "terminal.attach", json!({"terminal": id.0, "cols": cols, "rows": rows}))
        };
        let visitor = Conn::new(&state, guest(1), 2);
        let _ = attach(&visitor, 50, 20);
        assert_eq!(size(), crate::state::RESTORED_SIZE, "not a guest's");
        let first = Conn::new(&state, owner(), 3);
        attach(&first, 120, 40).unwrap();
        assert_eq!(size(), (120, 40), "the first owner's");
        let second = Conn::new(&state, owner(), 4);
        attach(&second, 90, 30).unwrap();
        assert_eq!(size(), (120, 40), "not the second's");
    }

    #[test]
    fn frame_limits_refuse_in_place() {
        let b = |id: &str, label: &str| Button {
            id: id.into(),
            label: label.into(),
            icon: None,
            pressed: None,
            disabled: None,
        };
        assert!(buttons_ok(Some(vec![b("a", "A"); 1])).is_ok());
        assert!(buttons_ok(Some((0..5).map(|i| b(&i.to_string(), "x")).collect())).is_err());
        assert!(buttons_ok(Some(vec![b("a", "A"), b("a", "B")])).is_err());
        assert!(buttons_ok(Some(vec![b("a b", "A")])).is_err());
        assert!(buttons_ok(Some(vec![b(&"a".repeat(41), "A")])).is_err());
        assert!(buttons_ok(Some(vec![b("a", &"x".repeat(41))])).is_err());
        assert!(buttons_ok(Some(vec![b("a", "")])).is_err());
        assert!(title_ok(Some("t".repeat(81))).is_err());
        assert_eq!(title_ok(Some("a\nb".into())).unwrap(), Some("a b".into()));
    }
}
