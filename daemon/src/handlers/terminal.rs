//! The `terminal.*` handlers. The router has already checked the grant on the resolved terminal or project, so a
//! handler only checks what the grant rule cannot: sizes and input within bounds, and that the caller attached.

use std::time::Duration;

use agentloft_protocol::{
    Empty, EntryId, EntryPlace, ErrorCode, MenuEntry, MenuScope, MoveTo, PATHS_MAX, Side, TerminalAttach,
    TerminalClose, TerminalDetach, TerminalFit, TerminalFitResult, TerminalForeground, TerminalForegroundResult,
    TerminalId, TerminalInput, TerminalOpen, TerminalOpenEntry, TerminalOpenEntryResult, TerminalOpenResult,
    TerminalPaths, TerminalPathsResult, TerminalRename, TerminalRestart, TerminalViewport, WireError, Zone,
};

use crate::access::Identity;
use crate::files::allowed::{Rule, among};
use crate::folders::Readers;
use crate::handlers::browser::{home, too_wide};
use crate::handlers::overlay::{launch_ok, opener};
use crate::ports::At;
use std::sync::Arc;

use futures_util::FutureExt;

use crate::router::{Call, ConnectionId, HandlerError, Limit, Router, Soon};
use crate::state::{Open, State};
use crate::terminal::{MAX_COLS, MAX_ROWS};
use crate::viewers::Live;

/// The largest terminal side accepted, in cells; past [`MAX_COLS`] or [`MAX_ROWS`] it is cut to them.
pub const MAX_SIDE: u16 = 1000;
/// The most input one `terminal.input` carries, in bytes.
pub const MAX_INPUT: usize = 64 * 1024;
/// How long a close waits for the program before telling the viewers it is gone.
pub const CLOSE_WAIT: Duration = Duration::from_secs(2);
/// How long an agent's open may take, its adapter's own 10 s within it.
const OPEN_WAIT: Limit = Limit::taking(crate::agents::start::START_CALL.as_secs());

pub(crate) fn size(cols: u16, rows: u16) -> Result<(u16, u16), HandlerError> {
    let ok = |n: u16| (1..=MAX_SIDE).contains(&n);
    if ok(cols) && ok(rows) {
        Ok((cols.min(MAX_COLS), rows.min(MAX_ROWS)))
    } else {
        Err(HandlerError::bad_params(format!("cols and rows are 1 to {MAX_SIDE}, not {cols}x{rows}")))
    }
}

/// An empty attach bucket: retry after `retry_ms`.
fn limited(retry_ms: u32) -> HandlerError {
    let mut e = WireError::new(ErrorCode::Limited, format!("too many attaches, retry in {retry_ms} ms"));
    e.retry_ms = Some(retry_ms);
    HandlerError::from(e)
}

/// The terminal the router resolved: a running (or exited) one; a tab with no process is "not running", and one
/// removed in between is closed.
pub(super) fn live(state: &State, id: TerminalId) -> Result<std::sync::Arc<Live>, HandlerError> {
    state
        .terminal(id)
        .ok_or_else(|| HandlerError::failed(if state.is_dormant(id) { "not running" } else { "terminal closed" }))
}

fn is_agent(open: &Open) -> bool {
    is_agent_launch(&open.launch)
}

fn is_agent_launch(launch: &crate::ports::Launch) -> bool {
    matches!(launch, crate::ports::Launch::Agent { .. })
}

/// An agent's tab, through its adapter: whose work it is comes from the caller and what caused the call.
async fn open_agent(state: Arc<State>, call: &Call, open: Open) -> Result<(TerminalId, bool), HandlerError> {
    Ok(crate::agents::start::open(state, &call.identity, call.cause.as_ref(), open).await?)
}

/// The most lookups at once, of all connections: past it they are refused, so ones stuck on a network volume that
/// sleeps cannot use up the threads the daemon's other blocking work shares.
const LOOKING_MOST: usize = 8;
static LOOKING: Readers = Readers::new(LOOKING_MOST);

/// A connection's place to look for files, held till the looking really ends: that may be long after its caller was
/// told `timeout`. Refused at once meanwhile, so no call of the window waits behind a volume that does not answer.
fn place_to_look(state: &State, connection: ConnectionId) -> Result<impl Send + use<>, HandlerError> {
    let own = state.paths_slot(connection).try_acquire_owned().ok();
    own.and_then(|own| Some((own, LOOKING.enter()?))).ok_or_else(|| {
        let mut e = WireError::new(ErrorCode::Limited, "the paths asked about before are still looked for");
        e.retry_ms = Some(LOOK_AGAIN_MS);
        HandlerError::from(e)
    })
}

/// When to ask again while a lookup is going on.
const LOOK_AGAIN_MS: u32 = 200;

/// Runs `look` off the runtime. It keeps its `place` till it ends, whether or not anybody still waits for it.
async fn looking<R: Send + 'static>(
    place: impl Send + 'static,
    look: impl FnOnce() -> R + Send + 'static,
) -> Result<R, HandlerError> {
    let held = move || {
        let _place = place;
        look()
    };
    tokio::task::spawn_blocking(held).await.map_err(|_| HandlerError::failed("nothing could be read"))
}

/// Which of `words` are files: looked for in the folder of the program in front, then in the project.
async fn paths(
    state: Arc<State>,
    call: &Call,
    terminal: TerminalId,
    words: Vec<String>,
) -> Result<TerminalPathsResult, HandlerError> {
    if words.len() > PATHS_MAX {
        return Err(HandlerError::bad_params(format!("at most {PATHS_MAX} paths at once")));
    }
    let place = place_to_look(&state, call.connection)?;
    state.take_paths(call.connection, words.len()).map_err(|retry_ms| {
        let mut e = WireError::new(ErrorCode::Limited, format!("too many paths, retry in {retry_ms} ms"));
        e.retry_ms = Some(retry_ms);
        HandlerError::from(e)
    })?;
    let closed = || HandlerError::failed("terminal closed");
    let project = state.tab(terminal).and_then(|t| state.model.project(&t.project)).ok_or_else(closed)?;
    let look = move || {
        let from = state.terminal(terminal).and_then(|live| live.terminal.front_folder());
        let allowed = state.folders.folders_of(&project.id);
        let never = |folder: &std::path::Path| too_wide(&state, folder, "file");
        let rule = Rule { allowed: &allowed, never: &never };
        among(&words, from.as_deref(), home().as_deref(), &project.folder, &rule)
    };
    Ok(TerminalPathsResult { files: looking(place, look).await? })
}

pub fn register(r: &mut Router<State>) {
    // An agent's open waits for its adapter (a cold start included); any other answers at once.
    r.add_either::<TerminalOpen>(OPEN_WAIT, |state: &State, caller, p| {
        let opened = || -> Result<Open, HandlerError> {
            let size = size(p.cols, p.rows)?;
            launch_ok(&p.launch)?;
            let open = Open {
                project: p.project,
                launch: p.launch,
                title: p.title,
                frame_title: None,
                at: At::Main(p.place.unwrap_or(MoveTo::Tab { before: None })),
                entry: None,
                size: Some(size),
                colours: state.appearance(caller.connection).unwrap_or_default(),
                cwd: None,
                file: None,
                name: None,
                mode: None,
            };
            Ok(open)
        };
        let open = match opened() {
            Ok(open) => open,
            Err(e) => return Soon::Now(Err(e)),
        };
        if is_agent(&open) {
            return Soon::Later(Box::new(move |state, call| {
                let state = state.clone();
                async move { Ok(TerminalOpenResult { terminal: open_agent(state, &call, open).await?.0 }) }.boxed()
            }));
        }
        Soon::Now(state.open_at(caller, open).map(|(terminal, _)| TerminalOpenResult { terminal }))
    });
    r.add_either::<TerminalOpenEntry>(OPEN_WAIT, |state: &State, caller, p| {
        let opened = || -> Result<(Open, bool), HandlerError> {
            let size = size(p.cols, p.rows)?;
            let settings = state.settings().ok_or_else(|| HandlerError::failed("no settings"))?;
            let entry = settings
                .new_tab_menu
                .into_iter()
                .find(|e| e.id == p.entry.0)
                .filter(|e| match &e.scope {
                    MenuScope::All => true,
                    MenuScope::Project(only) => only == &p.project,
                })
                .ok_or_else(|| HandlerError::failed("no such entry in this project's menu"))?;
            launch_ok(&entry.launch)?;
            // What the person wrote in Settings is a line of theirs, also one stored as words.
            let entry = MenuEntry { launch: crate::shell_line::of_entry(entry.launch), ..entry };
            // A tab or a split opens anew each time; a panel or an overlay entry runs once.
            let (at, once) = match entry.place {
                EntryPlace::Tab => (At::Main(MoveTo::Tab { before: None }), false),
                EntryPlace::Split => {
                    let to = match p.anchor {
                        Some(pane) => MoveTo::Beside { pane: pane.into(), side: Side::Right },
                        None => MoveTo::Tab { before: None },
                    };
                    (At::Main(to), false)
                }
                EntryPlace::Bottom => (At::Main(MoveTo::Dock { zone: Zone::Bottom, before: None }), true),
                EntryPlace::Right => (At::Main(MoveTo::Dock { zone: Zone::Right, before: None }), true),
                EntryPlace::Left => (At::Main(MoveTo::Dock { zone: Zone::Left, before: None }), true),
                EntryPlace::Overlay => {
                    (At::Overlay { size: entry.size, opener: opener(&caller.identity, caller.connection) }, true)
                }
            };
            let overlay = entry.place == EntryPlace::Overlay;
            // Its label is its title, wherever it opens, and an overlay's frame says it too.
            let open = Open {
                project: p.project,
                launch: entry.launch,
                title: Some(entry.label.clone()),
                frame_title: overlay.then(|| entry.label.clone()),
                at,
                entry: once.then(|| EntryId(entry.id.clone())),
                size: Some(size),
                colours: state.appearance(caller.connection).unwrap_or_default(),
                cwd: None,
                file: None,
                name: None,
                mode: None,
            };
            Ok((open, overlay))
        };
        let (open, overlay) = match opened() {
            Ok(opened) => opened,
            Err(e) => return Soon::Now(Err(e)),
        };
        if is_agent(&open) {
            return Soon::Later(Box::new(move |state, call| {
                let state = state.clone();
                async move {
                    let (terminal, existing) = open_agent(state.clone(), &call, open).await?;
                    if overlay && !existing {
                        state.hear_opened_from(terminal, call.connection, &call.outbox);
                    }
                    Ok(TerminalOpenEntryResult { terminal, existing })
                }
                .boxed()
            }));
        }
        Soon::Now(state.open_at(caller, open).map(|(terminal, existing)| {
            if overlay && !existing {
                state.hear_opened(terminal, caller);
            }
            TerminalOpenEntryResult { terminal, existing }
        }))
    });
    r.add::<TerminalClose>(|state: &State, _, p| {
        state.close(p.terminal)?;
        Ok(Empty {})
    });
    r.add::<TerminalForeground>(|state: &State, _, p| {
        // A tab whose program ended runs nothing.
        let front = state.terminal(p.terminal).and_then(|live| live.terminal.foreground());
        Ok(TerminalForegroundResult { running: front.is_some(), program: front.and_then(|f| f.program) })
    });
    // The grant left only the person here: what a terminal's text names is nobody else's to learn.
    r.add_later::<TerminalPaths>(Limit::DEFAULT, |state, call, p| {
        let state = state.clone();
        async move { paths(state, &call, p.terminal, p.paths).await }.boxed()
    });
    // An agent's tab starts again through its adapter (its session resumed, or a new one when `fresh`).
    r.add_either::<TerminalRestart>(OPEN_WAIT, |state: &State, caller, p| {
        let agent = state.model.terminal_records().iter().any(|r| r.id == p.terminal && is_agent_launch(&r.launch));
        let colours = state.appearance(caller.connection);
        if agent {
            return Soon::Later(Box::new(move |state, _| {
                let state = state.clone();
                async move {
                    crate::agents::start::run_again(&state, p.terminal, p.fresh, colours).await?;
                    state.tab(p.terminal).ok_or_else(|| HandlerError::failed("terminal closed"))
                }
                .boxed()
            }));
        }
        // An installer runs again by `agents.install` alone, which is the person's from a window.
        if state.tab(p.terminal).is_some_and(|t| t.install.is_some()) {
            return Soon::Now(Err(HandlerError::failed("an agent's installer runs again by installing the agent")));
        }
        let restarted = state.restart(p.terminal, colours).map_err(HandlerError::from);
        Soon::Now(restarted.and_then(|_| state.tab(p.terminal).ok_or_else(|| HandlerError::failed("terminal closed"))))
    });
    r.add::<TerminalRename>(|state: &State, _, p| {
        // The store keeps the person's title; the program's stays beside it, in memory.
        let change = crate::ports::TerminalChange { title: Some(p.title) };
        state.records.update_terminal(p.terminal, change)?;
        state.tab(p.terminal).ok_or_else(|| HandlerError::failed("terminal closed"))
    });
    r.add::<TerminalAttach>(|state: &State, caller, p| {
        let viewport = size(p.cols, p.rows)?;
        let live = live(state, p.terminal)?;
        state.take_attach(caller.connection).map_err(limited)?;
        let attached = live.attach(caller, viewport, state.snapshot_slot(caller.connection))?;
        // A terminal started without a screen takes its first owner's: the resize follows the snapshot, in order.
        if matches!(caller.identity, Identity::Owner { .. }) && state.take_sizeless(p.terminal) {
            live.fit(caller.connection, false)?;
        }
        Ok(attached)
    });
    r.add::<TerminalDetach>(|state: &State, caller, p| {
        live(state, p.terminal)?.detach(caller.connection);
        Ok(Empty {})
    });
    r.add::<TerminalViewport>(|state: &State, caller, p| {
        let viewport = size(p.cols, p.rows)?;
        live(state, p.terminal)?.viewport(caller.connection, viewport)?;
        Ok(Empty {})
    });
    r.add::<TerminalInput>(|state: &State, caller, p| {
        if p.data.len() > MAX_INPUT {
            return Err(HandlerError::bad_params(format!("input is at most {MAX_INPUT} bytes")));
        }
        let colours = state.appearance(caller.connection);
        let live = live(state, p.terminal)?;
        live.input_coloured(caller.connection, p.data.as_bytes(), colours)?;
        if live.keys_to_keep() && state.keep_typed(p.terminal) {
            live.keys_kept();
        }
        Ok(Empty {})
    });
    r.add::<TerminalFit>(|state: &State, caller, p| {
        let live = live(state, p.terminal)?;
        let (cols, rows) = live.fit(caller.connection, p.if_unowned)?;
        state.colours_follow_owner(&live, caller.connection);
        Ok(TerminalFitResult { cols, rows })
    });
}

#[cfg(test)]
mod tests {
    use super::{LOOK_AGAIN_MS, looking, place_to_look};
    use crate::ports::CreateTab as _;
    use crate::router::ConnectionId;
    use std::sync::Arc;

    use agentloft_protocol::{ErrorCode, WireError};
    use serde_json::{Value, json};

    use crate::server::Connections;
    use crate::state::{State, fake_state, guest, owner};
    use crate::terminal::fake::{FakeLog, FakeScript};
    use crate::viewers::testing::{Conn, Got};

    fn echo() -> FakeScript {
        FakeScript { echo: true, ..FakeScript::default() }
    }

    /// Project p1 and p2 with an echoing program open in p1 (terminal 1) at 100x30.
    fn setup(script: FakeScript) -> (Arc<State>, Arc<FakeLog>, crate::router::Router<State>) {
        let (state, log) = fake_state(&["p1", "p2"], script);
        let r = crate::router();
        let me = Conn::new(&state, owner(), 99);
        let opened = me.call(
            &r,
            &state,
            "terminal.open",
            json!({"project": "p1", "launch": {"kind": "command", "argv": ["cat"]}, "cols": 100, "rows": 30}),
        );
        assert_eq!(opened.unwrap(), json!({"terminal": 1}));
        (state, log, r)
    }

    fn failed(err: WireError, message: &str) {
        assert_eq!((err.code, err.message.as_str()), (ErrorCode::Failed, message));
    }

    /// [`setup`], keeping the fake's fan-out, so connections can join it and hear every client's events.
    fn setup_joined(script: FakeScript) -> (Fake, crate::router::Router<State>) {
        let f = fake(&["p1", "p2"], script);
        let r = crate::router();
        let open = json!({"project": "p1", "launch": {"kind": "command", "argv": ["cat"]}, "cols": 100, "rows": 30});
        assert_eq!(
            Conn::new(&f.state, owner(), 99).call(&r, &f.state, "terminal.open", open).unwrap(),
            json!({"terminal": 1})
        );
        (f, r)
    }

    fn attach(cols: u16, rows: u16) -> Value {
        json!({"terminal": 1, "cols": cols, "rows": rows})
    }

    fn size_event(g: &Got) -> Option<Value> {
        match g {
            Got::Event { topic, data, .. } if topic == "terminal.size" => Some(data.clone()),
            _ => None,
        }
    }

    /// A program's end, as every client is told it: `terminal.changed` with an exited state.
    fn is_exit(g: &Got) -> bool {
        matches!(g, Got::Event { topic, data, .. } if topic == "terminal.changed" && data["state"]["kind"] == "exited")
    }

    /// The exited state an exit event carries.
    fn exit_state(g: &Got) -> serde_json::Value {
        let Got::Event { data, .. } = g else { panic!("not an event: {g:?}") };
        data["state"].clone()
    }

    #[tokio::test]
    async fn input_fit_and_viewport_before_attach_answer_attach_first() {
        let (state, log, r) = setup(echo());
        let c = Conn::new(&state, owner(), 1);
        failed(c.call(&r, &state, "terminal.input", json!({"terminal": 1, "data": "x"})).unwrap_err(), "attach first");
        failed(c.call(&r, &state, "terminal.fit", json!({"terminal": 1})).unwrap_err(), "attach first");
        failed(c.call(&r, &state, "terminal.viewport", attach(80, 24)).unwrap_err(), "attach first");
        assert!(log.writes().is_empty());
        assert_eq!(state.terminal(agentloft_protocol::TerminalId(1)).unwrap().owner(), None);
    }

    #[tokio::test]
    async fn bad_sizes_and_oversized_data_answer_bad_params() {
        let (state, _, r) = setup(echo());
        let c = Conn::new(&state, owner(), 1);
        for (cols, rows) in [(0, 24), (80, 0), (1001, 24), (80, 1001)] {
            let open = json!({"project": "p1", "launch": {"kind": "shell"}, "cols": cols, "rows": rows});
            assert_eq!(c.call(&r, &state, "terminal.open", open).unwrap_err().code, ErrorCode::BadParams);
            assert_eq!(
                c.call(&r, &state, "terminal.attach", attach(cols, rows)).unwrap_err().code,
                ErrorCode::BadParams
            );
        }
        assert_eq!(c.call(&r, &state, "terminal.attach", attach(1000, 1)).unwrap()["chunk"], 0);
        for (cols, rows) in [(0, 24), (1001, 24)] {
            assert_eq!(
                c.call(&r, &state, "terminal.viewport", attach(cols, rows)).unwrap_err().code,
                ErrorCode::BadParams
            );
        }
        let big = "x".repeat(64 * 1024 + 1);
        let err = c.call(&r, &state, "terminal.input", json!({"terminal": 1, "data": big})).unwrap_err();
        assert_eq!(err.code, ErrorCode::BadParams);
        let fits = "x".repeat(64 * 1024);
        assert!(c.call(&r, &state, "terminal.input", json!({"terminal": 1, "data": fits})).is_ok());
        let empty = json!({"project": "p1", "launch": {"kind": "command", "argv": []}, "cols": 80, "rows": 24});
        assert_eq!(c.call(&r, &state, "terminal.open", empty).unwrap_err().code, ErrorCode::BadParams);
    }

    #[tokio::test]
    async fn the_21st_attach_in_a_burst_is_limited() {
        let (state, _, r) = setup(echo());
        let c = Conn::new(&state, owner(), 1);
        // A refused attach costs nothing: a bad size is answered before a token is taken.
        for _ in 0..30 {
            assert_eq!(c.call(&r, &state, "terminal.attach", attach(0, 24)).unwrap_err().code, ErrorCode::BadParams);
        }
        for i in 0..20 {
            c.call(&r, &state, "terminal.attach", attach(80, 24)).unwrap_or_else(|e| panic!("attach {}: {e:?}", i + 1));
        }
        let err = c.call(&r, &state, "terminal.attach", attach(80, 24)).unwrap_err();
        assert_eq!(err.code, ErrorCode::Limited);
        let retry = err.retry_ms.expect("a limited answer says when to retry");
        assert!((1..=200).contains(&retry), "retry in {retry} ms");
        let other = Conn::new(&state, owner(), 2);
        assert!(other.call(&r, &state, "terminal.attach", attach(80, 24)).is_ok(), "each connection has its own");
    }

    /// A volume that does not answer holds one lookup of a window, however often it asks: every other is refused at once,
    /// also after the first one's caller gave up, until the volume has answered.
    #[tokio::test]
    async fn a_lookup_that_hangs_is_the_window_s_only_one() {
        let (state, _, _) = setup(echo());
        let [window, other] = [ConnectionId(1), ConnectionId(2)];
        let (answers, volume) = std::sync::mpsc::channel::<()>();
        let place = place_to_look(&state, window).unwrap();
        let call = tokio::spawn(looking(place, move || {
            let _ = volume.recv();
        }));
        tokio::task::yield_now().await;
        for given_up in [false, true] {
            if given_up {
                call.abort();
            }
            let refused = place_to_look(&state, window).err().expect("one is still looked for").0;
            assert_eq!((refused.code, refused.retry_ms), (ErrorCode::Limited, Some(LOOK_AGAIN_MS)), "{given_up}");
            assert!(place_to_look(&state, other).is_ok(), "another window has its own");
        }
        assert!(call.await.unwrap_err().is_cancelled());
        assert!(place_to_look(&state, window).is_err());
        answers.send(()).unwrap();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        while place_to_look(&state, window).is_err() {
            assert!(std::time::Instant::now() < deadline, "its end gives the place back");
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
    }

    #[tokio::test(start_paused = true)]
    async fn five_a_second_pass() {
        let (state, _, r) = setup(echo());
        let c = Conn::new(&state, owner(), 1);
        for _ in 0..20 {
            c.call(&r, &state, "terminal.attach", attach(80, 24)).unwrap();
        }
        for round in 0..25 {
            tokio::time::advance(std::time::Duration::from_millis(200)).await;
            assert!(c.call(&r, &state, "terminal.attach", attach(80, 24)).is_ok(), "round {round}: one every 200 ms");
            let again = c.call(&r, &state, "terminal.attach", attach(80, 24)).unwrap_err();
            assert_eq!((again.code, again.retry_ms), (ErrorCode::Limited, Some(200)), "round {round}");
        }
    }

    #[tokio::test]
    async fn sides_over_the_cap_are_clamped() {
        let (state, log, r) = setup(echo());
        let c = Conn::new(&state, owner(), 1);
        let open = json!({"project": "p1", "launch": {"kind": "shell"}, "cols": 1000, "rows": 201});
        c.call(&r, &state, "terminal.open", open).unwrap();
        let spawned = log.spawns().last().cloned().unwrap();
        assert_eq!((spawned.cols, spawned.rows), (500, 200), "opened at the cap");
        // Terminal 1 is 100x30: a viewport over the cap, taken by a keystroke, sizes it to the cap.
        c.call(&r, &state, "terminal.attach", attach(501, 1000)).unwrap();
        c.call(&r, &state, "terminal.input", json!({"terminal": 1, "data": "x"})).unwrap();
        assert_eq!(state.terminal(agentloft_protocol::TerminalId(1)).unwrap().terminal.size(), (500, 200));
        c.call(&r, &state, "terminal.viewport", attach(1000, 199)).unwrap();
        assert_eq!(
            c.call(&r, &state, "terminal.fit", json!({"terminal": 1})).unwrap(),
            json!({"cols": 500, "rows": 199})
        );
    }

    #[tokio::test]
    async fn a_full_write_queue_answers_failed() {
        let (state, _, r) = setup(FakeScript { stall_writes: true, ..FakeScript::default() });
        let c = Conn::new(&state, owner(), 1);
        c.call(&r, &state, "terminal.attach", attach(80, 24)).unwrap();
        let chunk = "y".repeat(64 * 1024);
        let mut answers = Vec::new();
        for _ in 0..40 {
            answers.push(c.call(&r, &state, "terminal.input", json!({"terminal": 1, "data": chunk})));
        }
        let refused = answers.iter().position(Result::is_err).expect("the 1 MiB queue fills");
        assert!(refused <= 17, "refused only after {refused} chunks");
        let refusal = answers[refused].clone().unwrap_err();
        assert_eq!(
            (refusal.code, refusal.message.as_str()),
            (ErrorCode::InputFull, "the program is not reading its input")
        );
    }

    #[tokio::test]
    async fn terminal_exit_reaches_viewers_on_close() {
        let (f, r) = setup_joined(echo());
        let (state, log) = (f.state.clone(), f.log.clone());
        let mut a = Conn::new(&state, owner(), 1).join(&f.fanout);
        let mut g = Conn::new(&state, guest(1), 2).join(&f.fanout);
        a.call(&r, &state, "terminal.attach", attach(100, 30)).unwrap();
        g.call(&r, &state, "terminal.attach", attach(100, 30)).unwrap();
        assert_eq!(a.call(&r, &state, "terminal.close", json!({"terminal": 1})).unwrap(), json!({}));
        for c in [&mut a, &mut g] {
            let exit = c.until(is_exit).await;
            assert_eq!(
                exit_state(&exit),
                json!({"kind": "exited", "code": null, "closed": true}),
                "killed by a signal"
            );
        }
        assert_eq!(log.kills(), 1);
        // Removed after the event: the terminal is now unknown, so even the owner is refused.
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        assert_eq!(a.call(&r, &state, "terminal.attach", attach(80, 24)).unwrap_err().code, ErrorCode::Refused);
    }

    /// The program's own exit and the close both announce it; whichever wins, every viewer gets exactly one
    /// end (`terminal.changed`, exited) before the terminal is removed. Many rounds on several threads, to give the race room.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn every_viewer_gets_exactly_one_exit_on_close() {
        let (f, r) = setup_joined(echo());
        let state = f.state.clone();
        let me = Conn::new(&state, owner(), 1);
        for round in 0..200u32 {
            let opened = me
                .call(
                    &r,
                    &state,
                    "terminal.open",
                    json!({"project": "p1", "launch": {"kind": "command", "argv": ["cat"]}, "cols": 80, "rows": 24}),
                )
                .unwrap();
            let t = opened["terminal"].clone();
            f.fanout.clear();
            let mut a = Conn::new(&state, owner(), 10 + 2 * round).join(&f.fanout);
            let mut g = Conn::new(&state, guest(1), 11 + 2 * round).join(&f.fanout);
            for c in [&mut a, &mut g] {
                c.call(&r, &state, "terminal.attach", json!({"terminal": t, "cols": 80, "rows": 24})).unwrap();
                assert!(matches!(c.next().await, Got::Snapshot { .. }));
            }
            a.call(&r, &state, "terminal.close", json!({"terminal": t})).unwrap();
            let id = agentloft_protocol::TerminalId(t.as_u64().unwrap() as u32);
            let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(5);
            while state.terminal(id).is_some() {
                assert!(tokio::time::Instant::now() < deadline, "round {round}: the terminal is removed");
                tokio::time::sleep(std::time::Duration::from_millis(1)).await;
            }
            // Removed, so everything for it is queued: count what each viewer got.
            for (who, c) in [("owner", &mut a), ("reader", &mut g)] {
                let mut exits = 0;
                while let Some(g) = c.within(20).await {
                    if is_exit(&g) {
                        exits += 1;
                    }
                }
                assert_eq!(exits, 1, "round {round}: the {who} was told {exits} ends");
            }
        }
    }

    /// A project is shown while an owner connection watches one of its terminals: a guest's watching does not count,
    /// and a detach or a disconnect takes it out.
    #[tokio::test]
    async fn presence_follows_owner_attachments() {
        let (state, _, r) = setup(echo());
        let presence = state.presence();
        let p1 = || std::collections::BTreeSet::from([agentloft_protocol::ProjectId("p1".into())]);
        let g = Conn::new(&state, crate::state::guest(1), 3);
        g.call(&r, &state, "terminal.attach", attach(100, 30)).unwrap();
        assert!(presence.borrow().is_empty(), "a guest's watching");
        let a = Conn::new(&state, owner(), 1);
        a.call(&r, &state, "terminal.attach", attach(100, 30)).unwrap();
        assert_eq!(*presence.borrow(), p1());
        let b = Conn::new(&state, owner(), 2);
        b.call(&r, &state, "terminal.attach", attach(100, 30)).unwrap();
        a.call(&r, &state, "terminal.detach", json!({"terminal": 1})).unwrap();
        assert_eq!(*presence.borrow(), p1(), "another owner still watches");
        crate::server::Connections::disconnected(state.as_ref(), b.id());
        assert!(presence.borrow().is_empty(), "the last one left");
    }

    #[tokio::test]
    async fn viewport_and_fit_on_a_closing_terminal_answer_failed() {
        let (state, _, r) = setup(echo());
        let a = Conn::new(&state, owner(), 1);
        a.call(&r, &state, "terminal.attach", attach(100, 30)).unwrap();
        // Closing, not yet removed.
        assert!(state.terminal(agentloft_protocol::TerminalId(1)).unwrap().close());
        failed(
            a.call(&r, &state, "terminal.viewport", json!({"terminal": 1, "cols": 90, "rows": 20})).unwrap_err(),
            "terminal closed",
        );
        failed(a.call(&r, &state, "terminal.fit", json!({"terminal": 1})).unwrap_err(), "terminal closed");
        failed(
            a.call(&r, &state, "terminal.input", json!({"terminal": 1, "data": "x"})).unwrap_err(),
            "terminal closed",
        );
    }

    /// An owner change sent to the viewers skips one whose snapshot is not queued yet; that one is told after its
    /// snapshot instead.
    #[tokio::test]
    async fn a_viewer_not_started_gets_the_owner_after_its_snapshot() {
        let (state, _, r) = setup(echo());
        let mut b = Conn::new(&state, owner(), 2);
        b.call(&r, &state, "terminal.attach", attach(100, 30)).unwrap();
        assert!(matches!(b.next().await, Got::Snapshot { .. }));
        // `a` attaches, but its after-response work (the snapshot) has not run yet.
        let mut a = Conn::new(&state, owner(), 1);
        let live = state.terminal(agentloft_protocol::TerminalId(1)).unwrap();
        assert_eq!(live.attach(&a.caller, (100, 30), state.snapshot_slot(a.id())).unwrap().owner, None);
        // `b` takes the size: the same size, so only the owner changes.
        b.call(&r, &state, "terminal.fit", json!({"terminal": 1})).unwrap();
        let to_b = b.next().await;
        assert_eq!(size_event(&to_b), Some(json!({"terminal": 1, "cols": 100, "rows": 30, "owner": 2})));
        assert!(a.within(50).await.is_none(), "nothing before its snapshot");
        a.caller.run_after_response();
        assert!(matches!(a.next().await, Got::Snapshot { .. }));
        assert_eq!(size_event(&a.next().await), Some(json!({"terminal": 1, "cols": 100, "rows": 30, "owner": 2})));
    }

    /// A viewport narrower than the terminal's minimum changes nothing once the terminal is at it: taking the size
    /// with it is an owner change, and every viewer is told.
    #[tokio::test]
    async fn a_too_narrow_fit_that_changes_nothing_still_names_the_owner() {
        let (state, _, r) = setup(echo());
        let mut a = Conn::new(&state, owner(), 1);
        let mut b = Conn::new(&state, owner(), 2);
        for c in [&mut a, &mut b] {
            c.call(&r, &state, "terminal.attach", attach(1, 30)).unwrap();
            assert!(matches!(c.next().await, Got::Snapshot { .. }));
        }
        let narrowest = a.call(&r, &state, "terminal.fit", json!({"terminal": 1})).unwrap();
        b.until(|g| size_event(g).is_some_and(|s| s["owner"] == 1)).await;
        // `b` fits the same too-narrow viewport: no resize, so the owner change goes out on its own.
        assert_eq!(b.call(&r, &state, "terminal.fit", json!({"terminal": 1})).unwrap(), narrowest);
        let to_a = a.until(|g| size_event(g).is_some_and(|s| s["owner"] == 2)).await;
        let size = size_event(&to_a).unwrap();
        assert_eq!(
            (size["cols"].clone(), size["rows"].clone()),
            (narrowest["cols"].clone(), narrowest["rows"].clone())
        );
    }

    #[tokio::test]
    async fn input_to_an_exited_terminal_answers_failed() {
        let f =
            fake(&["p1"], FakeScript { output: vec![b"bye".to_vec()], exit: Some(Some(3)), ..FakeScript::default() });
        let state = f.state.clone();
        state
            .settings_store
            .set(agentloft_protocol::SettingChange::CloseOnExit(agentloft_protocol::CloseOnExit::Never))
            .unwrap(); // the exited view stays
        let r = crate::router();
        let open = json!({"project": "p1", "launch": {"kind": "command", "argv": ["cat"]}, "cols": 100, "rows": 30});
        let mut a = Conn::new(&state, owner(), 1).join(&f.fanout);
        Conn::new(&state, owner(), 99).call(&r, &state, "terminal.open", open).unwrap();
        a.call(&r, &state, "terminal.attach", attach(100, 30)).unwrap();
        let exit = a.until(is_exit).await;
        assert_eq!(exit_state(&exit), json!({"kind": "exited", "code": 3, "closed": false}));
        failed(
            a.call(&r, &state, "terminal.input", json!({"terminal": 1, "data": "x"})).unwrap_err(),
            "terminal exited",
        );
        // Still attachable until closed: a later viewer sees what it printed; its tab list says it exited.
        let mut b = Conn::new(&state, owner(), 2);
        b.call(&r, &state, "terminal.attach", attach(100, 30)).unwrap();
        assert!(matches!(b.next().await, Got::Snapshot { bytes, .. } if bytes == b"bye"));
        let exited = TabState::Exited { code: Some(3), closed: false };
        assert_eq!(state.live_status().status(agentloft_protocol::TerminalId(1)), (1, exited));
    }

    #[tokio::test]
    async fn a_guests_input_and_fit_are_refused_and_reach_nothing() {
        let (state, log, r) = setup(echo());
        let mut g = Conn::new(&state, guest(1), 1);
        g.call(&r, &state, "terminal.attach", attach(80, 24)).unwrap();
        assert!(matches!(g.next().await, Got::Snapshot { .. }), "a guest receives frames");
        let err = g.call(&r, &state, "terminal.input", json!({"terminal": 1, "data": "rm -rf ~"})).unwrap_err();
        assert_eq!(err.code, ErrorCode::Refused);
        assert_eq!(g.call(&r, &state, "terminal.fit", json!({"terminal": 1})).unwrap_err().code, ErrorCode::Refused);
        let live = state.terminal(agentloft_protocol::TerminalId(1)).unwrap();
        assert_eq!(live.owner(), None);
        assert!(!live.typed());
        // The owner's keys arrive and are the only ones.
        let o = Conn::new(&state, owner(), 2);
        o.call(&r, &state, "terminal.attach", attach(80, 24)).unwrap();
        o.call(&r, &state, "terminal.input", json!({"terminal": 1, "data": "marker"})).unwrap();
        g.until_bytes(b"marker").await;
        assert_eq!(log.writes(), b"marker");
    }

    #[tokio::test]
    async fn the_size_moves_only_on_a_gesture() {
        let (state, log, r) = setup(echo());
        let mut a = Conn::new(&state, owner(), 1);
        let mut b = Conn::new(&state, owner(), 2);
        let res = a.call(&r, &state, "terminal.attach", attach(80, 24)).unwrap();
        assert_eq!(res, json!({"cols": 100, "rows": 30, "chunk": 0, "owner": null}), "attaching takes nothing");
        b.call(&r, &state, "terminal.attach", attach(120, 40)).unwrap();
        a.call(&r, &state, "terminal.viewport", attach(70, 20)).unwrap();
        b.call(&r, &state, "terminal.viewport", attach(110, 35)).unwrap();
        let live = state.terminal(agentloft_protocol::TerminalId(1)).unwrap();
        assert_eq!(live.terminal.size(), (100, 30), "viewports never resize");
        assert!(log.resizes().is_empty());

        a.call(&r, &state, "terminal.input", json!({"terminal": 1, "data": "a"})).unwrap();
        assert_eq!(live.terminal.size(), (70, 20), "the typist's last viewport");
        for c in [&mut a, &mut b] {
            let size = c.until(|g| size_event(g).is_some()).await;
            assert_eq!(size_event(&size).unwrap(), json!({"terminal": 1, "cols": 70, "rows": 20, "owner": 1}));
        }
        // The owner's viewport now resizes; the other's still does not.
        a.call(&r, &state, "terminal.viewport", attach(75, 22)).unwrap();
        b.call(&r, &state, "terminal.viewport", attach(115, 36)).unwrap();
        assert_eq!(live.terminal.size(), (75, 22));

        assert_eq!(
            b.call(&r, &state, "terminal.fit", json!({"terminal": 1})).unwrap(),
            json!({"cols": 115, "rows": 36})
        );
        let size = a.until(|g| size_event(g).is_some_and(|d| d["owner"] == 2)).await;
        assert_eq!(size_event(&size).unwrap(), json!({"terminal": 1, "cols": 115, "rows": 36, "owner": 2}));
        assert_eq!(log.resizes(), [(70, 20), (75, 22), (115, 36)]);

        // A window that heard nobody had it, a moment ago: it takes it from nobody.
        let unowned = json!({"terminal": 1, "ifUnowned": true});
        let there = json!({"cols": 115, "rows": 36});
        assert_eq!(a.call(&r, &state, "terminal.fit", unowned.clone()).unwrap(), there);
        assert_eq!((live.owner(), live.terminal.size()), (Some(b.id()), (115, 36)));
        assert_eq!(b.call(&r, &state, "terminal.fit", unowned.clone()).unwrap(), there, "its own");

        // The owner disconnects: the size stays, nobody owns it.
        state.disconnected(b.id());
        let size = a.until(|g| size_event(g).is_some_and(|d| d["owner"].is_null())).await;
        assert_eq!(size_event(&size).unwrap(), json!({"terminal": 1, "cols": 115, "rows": 36, "owner": null}));
        assert_eq!(live.terminal.size(), (115, 36));
        assert_eq!(live.owner(), None);
        assert_eq!(a.call(&r, &state, "terminal.fit", unowned).unwrap(), json!({"cols": 75, "rows": 22}));
        assert_eq!(live.owner(), Some(a.id()));
    }

    #[tokio::test]
    async fn a_detach_by_the_owner_clears_it() {
        let (state, _, r) = setup(echo());
        let a = Conn::new(&state, owner(), 1);
        let mut b = Conn::new(&state, owner(), 2);
        a.call(&r, &state, "terminal.attach", attach(100, 30)).unwrap();
        b.call(&r, &state, "terminal.attach", attach(100, 30)).unwrap();
        a.call(&r, &state, "terminal.fit", json!({"terminal": 1})).unwrap();
        let taken = b.until(|g| size_event(g).is_some()).await;
        assert_eq!(size_event(&taken).unwrap()["owner"], 1, "an owner change alone is announced");
        a.call(&r, &state, "terminal.detach", json!({"terminal": 1})).unwrap();
        let cleared = b.until(|g| size_event(g).is_some()).await;
        assert_eq!(size_event(&cleared).unwrap(), json!({"terminal": 1, "cols": 100, "rows": 30, "owner": null}));
        failed(a.call(&r, &state, "terminal.input", json!({"terminal": 1, "data": "x"})).unwrap_err(), "attach first");
    }

    /// A size change sits between the output frames written before it and after it.
    #[tokio::test]
    async fn terminal_size_reaches_a_viewer_in_order_with_its_output() {
        let (state, _, r) = setup(echo());
        let a = Conn::new(&state, owner(), 1);
        let mut b = Conn::new(&state, owner(), 2);
        a.call(&r, &state, "terminal.attach", attach(60, 15)).unwrap();
        b.call(&r, &state, "terminal.attach", attach(100, 30)).unwrap();
        b.call(&r, &state, "terminal.input", json!({"terminal": 1, "data": "before"})).unwrap();
        b.until_bytes(b"before").await;
        a.call(&r, &state, "terminal.input", json!({"terminal": 1, "data": "after"})).unwrap();
        let seen = b.until_bytes(b"after").await;
        let resized = seen.iter().position(|g| size_event(g).is_some_and(|d| d["cols"] == 60)).expect("a size event");
        let after = seen
            .iter()
            .position(|g| matches!(g, Got::Output { bytes, .. } if bytes.windows(5).any(|w| w == b"after")))
            .unwrap();
        assert!(resized < after, "the size event precedes the output written at the new size: {seen:?}");
    }

    #[tokio::test]
    async fn attaching_again_resyncs_from_a_fresh_snapshot() {
        let (state, _, r) = setup(echo());
        let mut a = Conn::new(&state, owner(), 1);
        a.call(&r, &state, "terminal.attach", attach(100, 30)).unwrap();
        a.call(&r, &state, "terminal.input", json!({"terminal": 1, "data": "one"})).unwrap();
        a.until_bytes(b"one").await;
        let again = a.call(&r, &state, "terminal.attach", attach(100, 30)).unwrap();
        let snap = a.until(|g| matches!(g, Got::Snapshot { .. })).await;
        let Got::Snapshot { chunk, bytes, .. } = snap else { unreachable!() };
        assert_eq!(json!(chunk), again["chunk"]);
        assert_eq!(bytes, b"one");
        a.call(&r, &state, "terminal.input", json!({"terminal": 1, "data": "two"})).unwrap();
        let rest = a.until_bytes(b"two").await;
        let outputs = rest.iter().filter(|g| matches!(g, Got::Output { .. })).count();
        assert_eq!(outputs, 1, "one forwarder, not two: {rest:?}");
    }

    // ---- lifecycle: Run again, tabs with no process, spawns, tokens -------------------------------------------------

    use agentloft_protocol::TerminalId;

    use crate::access::Identity;
    use crate::ports::{AgentTokens, Launch, TabState, Terminals as _};
    use agentloft_protocol::{CloseOnExit, SettingChange};

    use crate::state::{Fake, fake, fake_with};

    fn p1() -> agentloft_protocol::ProjectId {
        agentloft_protocol::ProjectId("p1".into())
    }

    fn cat() -> Launch {
        Launch::Command { argv: vec!["cat".into()] }
    }

    /// The events the domain sends, as (topic, data), from a local shell's outbox added to the fanout.
    fn recorder(f: &Fake) -> impl Fn() -> Vec<(String, Value)> {
        let (outbox, _) = crate::ports::fake::recording_outbox(f.mem.clone());
        f.fanout.add(Identity::LocalShell, outbox.clone());
        move || {
            outbox
                .queued_text()
                .iter()
                .map(|t| serde_json::from_str::<Value>(t).unwrap())
                .map(|v| (v["topic"].as_str().unwrap_or_default().to_string(), v["data"].clone()))
                .collect()
        }
    }

    fn restart(c: &Conn, r: &crate::router::Router<State>, f: &Fake, id: TerminalId) -> Result<Value, WireError> {
        c.call(r, &f.state, "terminal.restart", json!({"terminal": id.0}))
    }

    async fn until_exited(f: &Fake, id: TerminalId) {
        for _ in 0..500 {
            if matches!(f.state.live_status().status(id).1, TabState::Exited { .. }) {
                return;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        panic!("terminal {} never exited", id.0);
    }

    #[tokio::test]
    async fn restart_runs_a_stopped_command_and_bumps_run() {
        let f = fake(&["p1"], echo());
        let id = f.state.records.create_tab(&p1(), cat(), None, &owner()).unwrap().id;
        f.state.restore().await;
        assert_eq!(f.state.live_status().status(id), (1, TabState::Stopped));
        let events = recorder(&f);
        let r = crate::router();
        let c = Conn::new(&f.state, owner(), 1);
        let info = restart(&c, &r, &f, id).unwrap();
        assert_eq!((info["run"].clone(), info["state"]["kind"].clone()), (json!(2), json!("running")));
        assert_eq!(f.log.spawns().len(), 1);
        assert_eq!(f.log.spawns()[0].argv, Some(vec!["cat".to_string()]));
        assert_eq!(f.state.live_status().status(id), (2, TabState::Running));
        let changed: Vec<Value> =
            events().into_iter().filter(|(t, _)| t == "terminal.changed").map(|(_, d)| d).collect();
        assert!(changed.iter().any(|d| d["run"] == 2 && d["state"]["kind"] == "running"), "{changed:?}");
        failed(restart(&c, &r, &f, id).unwrap_err(), "the tab is still running");
        assert_eq!(f.log.spawns().len(), 1);
    }

    #[tokio::test]
    async fn restart_replaces_the_run_and_drops_old_viewers() {
        let f =
            fake(&["p1"], FakeScript { output: vec![b"bye".to_vec()], exit: Some(Some(3)), ..FakeScript::default() });
        f.state
            .settings_store
            .set(agentloft_protocol::SettingChange::CloseOnExit(agentloft_protocol::CloseOnExit::Never))
            .unwrap(); // the exited view stays
        let r = crate::router();
        let c = Conn::new(&f.state, owner(), 1);
        let open = json!({"project": "p1", "launch": {"kind": "command", "argv": ["cat"]}, "cols": 90, "rows": 20});
        let id = TerminalId(c.call(&r, &f.state, "terminal.open", open).unwrap()["terminal"].as_u64().unwrap() as u32);
        let viewer = Conn::new(&f.state, owner(), 2);
        viewer.call(&r, &f.state, "terminal.attach", json!({"terminal": id.0, "cols": 90, "rows": 20})).unwrap();
        until_exited(&f, id).await;
        assert_eq!(f.state.live_status().status(id), (1, TabState::Exited { code: Some(3), closed: false }));
        let old = f.state.terminal(id).unwrap();
        assert!(old.resyncs(viewer.id()).is_some(), "attached to the first run");
        let info = restart(&c, &r, &f, id).unwrap();
        assert_eq!(info["run"], 2);
        let new = f.state.terminal(id).unwrap();
        assert!(!Arc::ptr_eq(&old, &new), "a new run in the registry");
        assert_eq!(new.run, 2);
        assert_eq!(old.resyncs(viewer.id()), None, "the old run's viewers are dropped");
        assert_eq!(new.resyncs(viewer.id()), None, "they attach again to the new run themselves");
        assert_eq!(f.log.spawns().len(), 2);
        assert_eq!((f.log.spawns()[1].cols, f.log.spawns()[1].rows), (90, 20), "at the earlier run's size");
    }

    #[tokio::test]
    async fn a_dormant_tab_is_not_attachable() {
        let f = fake(&["p1"], echo());
        let id = f.state.records.create_tab(&p1(), cat(), None, &owner()).unwrap().id;
        f.state.restore().await;
        let r = crate::router();
        let c = Conn::new(&f.state, owner(), 1);
        for method in ["terminal.attach", "terminal.viewport"] {
            let err = c.call(&r, &f.state, method, json!({"terminal": id.0, "cols": 80, "rows": 24})).unwrap_err();
            failed(err, "not running");
        }
        assert_eq!(c.call(&r, &f.state, "terminal.close", json!({"terminal": id.0})).unwrap(), json!({}));
        assert!(f.state.model.terminal_records().is_empty(), "closing it removes the record");
        assert!(!f.state.is_dormant(id));
    }

    #[tokio::test]
    async fn a_failed_spawn_leaves_no_tab() {
        let f = fake(&["p1"], FakeScript { fail_spawn: true, ..FakeScript::default() });
        let events = recorder(&f);
        let r = crate::router();
        let c = Conn::new(&f.state, owner(), 1);
        let open = json!({"project": "p1", "launch": {"kind": "command", "argv": ["nope"]}, "cols": 80, "rows": 24});
        assert_eq!(c.call(&r, &f.state, "terminal.open", open).unwrap_err().code, ErrorCode::Failed);
        assert!(f.state.model.terminal_records().is_empty(), "the record is gone");
        for (topic, data) in events() {
            if topic == "layout.changed" {
                assert_eq!(data["tabs"], json!([]), "no tab list names it");
            }
            assert_ne!(topic, "terminal.changed", "never announced");
        }
    }

    #[tokio::test]
    async fn a_command_argv_reaches_the_backend_as_given() {
        let f = fake(&["p1"], echo());
        let r = crate::router();
        let c = Conn::new(&f.state, owner(), 1);
        for argv in [json!(["sh", "-c", "x;y"]), json!(["printf", "a b"])] {
            let open = json!({"project": "p1", "launch": {"kind": "command", "argv": argv}, "cols": 80, "rows": 24});
            c.call(&r, &f.state, "terminal.open", open).unwrap();
        }
        let spawns = f.log.spawns();
        assert_eq!(
            spawns[0].argv,
            Some(vec!["sh".into(), "-c".into(), "x;y".into()]),
            "three args, no shell around them"
        );
        assert_eq!(spawns[1].argv, Some(vec!["printf".into(), "a b".into()]), "an argument with a space stays one");
    }

    #[tokio::test]
    async fn close_project_returns_without_waiting() {
        let f = fake(&["p1", "p2"], FakeScript { ignore_hangup: true, ..FakeScript::default() });
        let r = crate::router();
        let c = Conn::new(&f.state, owner(), 1);
        for project in ["p1", "p1", "p2"] {
            let open = json!({"project": project, "launch": {"kind": "shell"}, "cols": 80, "rows": 24});
            c.call(&r, &f.state, "terminal.open", open).unwrap();
        }
        let started = std::time::Instant::now();
        f.state.close_project(&p1());
        assert!(started.elapsed() < std::time::Duration::from_millis(500), "took {:?}", started.elapsed());
        assert!(f.state.terminal(TerminalId(1)).is_none() && f.state.terminal(TerminalId(2)).is_none(), "gone at once");
        assert!(f.state.terminal(TerminalId(3)).is_some(), "another project's terminal stays");
        assert_eq!(f.log.kills(), 2, "both hung up");
    }

    #[derive(Default)]
    struct Tokens {
        log: std::sync::Mutex<Vec<String>>,
        broken: bool,
    }

    impl AgentTokens for Tokens {
        fn mint(&self, terminal: TerminalId, run: u32) -> Result<String, String> {
            self.log.lock().unwrap().push(format!("mint {}/{run}", terminal.0));
            if self.broken {
                return Err("the generator failed".into());
            }
            Ok(format!("token-{}", terminal.0))
        }

        fn forget(&self, terminal: TerminalId, run: u32) {
            self.log.lock().unwrap().push(format!("forget {}/{run}", terminal.0));
        }
    }

    #[tokio::test]
    async fn every_run_gets_an_agent_token_and_loses_it_when_it_ends() {
        let tokens = Arc::new(Tokens::default());
        let t = tokens.clone();
        let f = fake_with(&["p1"], FakeScript { exit: Some(Some(0)), ..FakeScript::default() }, move |p, _| {
            p.agent_tokens = t;
        });
        f.state
            .settings_store
            .set(agentloft_protocol::SettingChange::CloseOnExit(agentloft_protocol::CloseOnExit::Never))
            .unwrap(); // the exited view stays
        let r = crate::router();
        let c = Conn::new(&f.state, owner(), 1);
        let open = json!({"project": "p1", "launch": {"kind": "command", "argv": ["true"]}, "cols": 80, "rows": 24});
        c.call(&r, &f.state, "terminal.open", open).unwrap();
        let env = f.log.spawns()[0].env.clone();
        assert!(env.contains(&("AGENTLOFT_TOKEN".to_string(), "token-1".to_string())), "{env:?}");
        until_exited(&f, TerminalId(1)).await;
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        restart(&c, &r, &f, TerminalId(1)).unwrap();
        until_exited(&f, TerminalId(1)).await;
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        c.call(&r, &f.state, "terminal.close", json!({"terminal": 1})).unwrap();
        let log = tokens.log.lock().unwrap().clone();
        let runs = ["mint 1/1", "forget 1/1", "mint 1/2", "forget 1/2", "forget 1/2"];
        assert_eq!(log, runs, "open, exit, Run again, exit, close");
    }

    /// A terminal whose agent token cannot be made is not started: its child would reach the socket as the local
    /// shell.
    #[tokio::test]
    async fn no_agent_token_no_spawn() {
        let tokens = Arc::new(Tokens { broken: true, ..Tokens::default() });
        let t = tokens.clone();
        let f = fake_with(&["p1"], FakeScript::default(), move |p, _| p.agent_tokens = t);
        let r = crate::router();
        let c = Conn::new(&f.state, owner(), 1);
        let open = json!({"project": "p1", "launch": {"kind": "shell"}, "cols": 80, "rows": 24});
        let err = c.call(&r, &f.state, "terminal.open", open).unwrap_err();
        assert_eq!(err.code, agentloft_protocol::ErrorCode::Failed, "{err:?}");
        assert!(f.log.spawns().is_empty(), "nothing was started");
    }

    #[tokio::test]
    async fn an_exit_is_announced_as_terminal_changed() {
        let f = fake(&["p1"], FakeScript { exit: Some(Some(7)), ..FakeScript::default() });
        f.state
            .settings_store
            .set(agentloft_protocol::SettingChange::CloseOnExit(agentloft_protocol::CloseOnExit::Never))
            .unwrap(); // the exited view stays
        let events = recorder(&f);
        let r = crate::router();
        let c = Conn::new(&f.state, owner(), 1);
        let open = json!({"project": "p1", "launch": {"kind": "command", "argv": ["false"]}, "cols": 80, "rows": 24});
        c.call(&r, &f.state, "terminal.open", open).unwrap();
        until_exited(&f, TerminalId(1)).await;
        for _ in 0..100 {
            let exited = events().into_iter().any(|(t, d)| {
                t == "terminal.changed" && d["state"] == json!({"kind": "exited", "code": 7, "closed": false})
            });
            if exited {
                assert_eq!(f.state.model.terminal_records().len(), 1, "the tab stays");
                return;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        panic!("no terminal.changed with the exit: {:?}", events());
    }

    /// Runs one program that ends with `exit` (`None`: killed by a signal) under a "Close a tab when its program exits"
    /// choice. `true` if its tab closed the way `terminal.close` closes one (the viewer told the exit, then the tab
    /// gone); `false` if it stayed, exited, for Run again.
    async fn closed_on_exit(choice: CloseOnExit, launch: serde_json::Value, exit: Option<i32>) -> bool {
        let script = FakeScript {
            output: vec![b"bye".to_vec()],
            wait_for_input: true,
            exit: Some(exit),
            ..FakeScript::default()
        };
        let f = fake(&["p1"], script);
        f.state.settings_store.set(SettingChange::CloseOnExit(choice)).unwrap();
        let r = crate::router();
        let mut c = Conn::new(&f.state, owner(), 1).join(&f.fanout);
        let open = json!({"project": "p1", "launch": launch, "cols": 80, "rows": 24});
        c.call(&r, &f.state, "terminal.open", open).unwrap();
        c.call(&r, &f.state, "terminal.attach", json!({"terminal": 1, "cols": 80, "rows": 24})).unwrap();
        c.call(&r, &f.state, "terminal.input", json!({"terminal": 1, "data": "exit\r"})).unwrap();
        let told = c.until(is_exit).await;
        assert_eq!(exit_state(&told), json!({"kind": "exited", "code": exit, "closed": false}), "{choice:?}");
        for _ in 0..50 {
            if f.state.model.terminal_records().is_empty() {
                assert!(f.state.terminal(TerminalId(1)).is_none(), "out of the registry too");
                return true;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        assert_eq!(f.state.live_status().status(TerminalId(1)), (1, TabState::Exited { code: exit, closed: false }));
        false
    }

    #[tokio::test]
    async fn a_run_that_ends_closes_its_tab_as_the_setting_says() {
        use CloseOnExit::{Always, Never, Success};
        let shell = || json!({"kind": "shell"});
        let command = || json!({"kind": "command", "argv": ["make"]});
        let cases = [
            (Always, command(), Some(1), true, "always: a command that failed"),
            (Always, shell(), None, true, "always: a shell killed by a signal"),
            (Never, shell(), Some(0), false, "never: a shell that exited"),
            (Never, command(), Some(0), false, "never: a command that succeeded"),
            (Success, shell(), Some(0), true, "success: Ctrl+D in a shell"),
            (Success, shell(), Some(1), true, "success: `false; exit` in a shell"),
            (Success, shell(), None, false, "success: a shell killed by a signal"),
            (Success, command(), Some(0), true, "success: a command that succeeded"),
            (Success, command(), Some(1), false, "success: a command that failed"),
        ];
        for (choice, launch, exit, closed, case) in cases {
            assert_eq!(closed_on_exit(choice, launch, exit).await, closed, "{case}");
        }
    }

    /// The daemon's own exit kills every program: their tabs stay, to be restored, whatever the setting.
    #[tokio::test]
    async fn the_daemons_exit_closes_no_tab() {
        let f = fake(&["p1"], echo());
        let r = crate::router();
        let c = Conn::new(&f.state, owner(), 1);
        for _ in 0..3 {
            let open = json!({"project": "p1", "launch": {"kind": "shell"}, "cols": 80, "rows": 24});
            c.call(&r, &f.state, "terminal.open", open).unwrap();
        }
        f.state.close_all(std::time::Duration::from_secs(2)).await;
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        assert_eq!(f.state.model.terminal_records().len(), 3);
    }

    // ---- colours: the program's colour queries answer the tab's colours ---------------------------------------------

    const OSC_11: &[u8] = b"\x1b]11;?\x07";

    /// A state whose terminals have a real grid, which answers queries.
    fn answering(script: FakeScript) -> Fake {
        fake_with(&["p1"], script, |_, spawner| {
            spawner.grid = Arc::new(|c, r| Box::new(crate::terminal::grid::AlacrittyGrid::new(c, r)) as Box<_>);
        })
    }

    fn appearance(bg: &str) -> Value {
        json!({"termFg": "#ffffff", "termBg": bg, "cursor": "#ffffff"})
    }

    fn answered(f: &Fake, rgb: &str) -> usize {
        let written = String::from_utf8_lossy(&f.log.writes()).into_owned();
        written.matches(&format!("\x1b]11;rgb:{rgb}\x07")).count()
    }

    /// Waits until the program got `n` answers naming `rgb` as the background.
    async fn until_answered(f: &Fake, rgb: &str, n: usize) {
        for _ in 0..500 {
            if answered(f, rgb) >= n {
                return;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        panic!("no answer {rgb} x{n}; the program got {:?}", String::from_utf8_lossy(&f.log.writes()));
    }

    fn type_query(c: &Conn, r: &crate::router::Router<State>, f: &Fake) {
        let data = String::from_utf8(OSC_11.to_vec()).unwrap();
        c.call(r, &f.state, "terminal.input", json!({"terminal": 1, "data": data})).unwrap();
    }

    #[tokio::test]
    async fn a_new_tab_answers_its_openers_background() {
        let f = answering(FakeScript { output: vec![OSC_11.to_vec()], ..FakeScript::default() });
        let r = crate::router();
        let c = Conn::new(&f.state, owner(), 1);
        c.call(&r, &f.state, "client.appearance", appearance("#102030")).unwrap();
        let open = json!({"project": "p1", "launch": {"kind": "shell"}, "cols": 80, "rows": 24});
        c.call(&r, &f.state, "terminal.open", open).unwrap();
        until_answered(&f, "1010/2020/3030", 1).await;
        assert_eq!(answered(&f, "0000/0000/0000"), 0, "the query at the program's first byte already had them");
    }

    #[tokio::test]
    async fn no_owner_answers_the_constants() {
        let f = answering(FakeScript { output: vec![OSC_11.to_vec()], ..FakeScript::default() });
        let r = crate::router();
        let c = Conn::new(&f.state, owner(), 1);
        c.call(&r, &f.state, "client.appearance", appearance("#102030")).unwrap();
        // A restored shell: no client opened it, nobody owns its size.
        f.state.records.create_tab(&p1(), Launch::Shell, None, &owner()).unwrap();
        f.state.restore().await;
        until_answered(&f, "0000/0000/0000", 1).await;
        assert_eq!(answered(&f, "1010/2020/3030"), 0);
    }

    #[tokio::test]
    async fn osc_11_answers_the_owners_background() {
        let f = answering(echo());
        let r = crate::router();
        let opener = Conn::new(&f.state, owner(), 1);
        let open = json!({"project": "p1", "launch": {"kind": "shell"}, "cols": 80, "rows": 24});
        opener.call(&r, &f.state, "terminal.open", open).unwrap();
        let b = Conn::new(&f.state, owner(), 2);
        b.call(&r, &f.state, "client.appearance", appearance("#102030")).unwrap();
        b.call(&r, &f.state, "terminal.attach", attach(80, 24)).unwrap();
        // Typing takes the size, and the colours with it, before the keys reach the program.
        type_query(&b, &r, &f);
        until_answered(&f, "1010/2020/3030", 1).await;
        // The owner leaves; a typist who reported no colours takes the size: the tab keeps the last ones.
        b.call(&r, &f.state, "terminal.detach", json!({"terminal": 1})).unwrap();
        opener.call(&r, &f.state, "terminal.attach", attach(80, 24)).unwrap();
        type_query(&opener, &r, &f);
        until_answered(&f, "1010/2020/3030", 2).await;
        // The owner reports colours: they apply at once.
        opener.call(&r, &f.state, "client.appearance", appearance("#405060")).unwrap();
        type_query(&opener, &r, &f);
        until_answered(&f, "4040/5050/6060", 1).await;
        assert_eq!(answered(&f, "0000/0000/0000"), 0);
    }

    #[tokio::test]
    async fn an_appearance_is_checked_and_ends_with_its_connection() {
        let f = fake(&["p1"], echo());
        let r = crate::router();
        let c = Conn::new(&f.state, owner(), 1);
        let err = c.call(&r, &f.state, "client.appearance", appearance("red")).unwrap_err();
        assert_eq!(err.code, ErrorCode::BadParams);
        assert_eq!(f.state.appearance(c.id()), None);
        c.call(&r, &f.state, "client.appearance", appearance("#102030")).unwrap();
        assert!(f.state.appearance(c.id()).is_some());
        f.state.disconnected(c.id());
        assert_eq!(f.state.appearance(c.id()), None, "dropped with the connection");
    }

    // ---- program titles ---------------------------------------------------------------------------------------------

    /// The model's records, with every call logged.
    struct Spy {
        inner: Arc<crate::ports::fake::MemModel>,
        calls: std::sync::Mutex<Vec<String>>,
    }

    impl Spy {
        fn log(&self, call: String) {
            self.calls.lock().unwrap().push(call);
        }
    }

    impl crate::ports::Records for Spy {
        fn create_terminal(
            &self,
            new: crate::ports::NewTerminal,
        ) -> Result<crate::ports::Created, crate::ports::LayoutError> {
            self.log("create_terminal".into());
            self.inner.create_terminal(new)
        }
        fn set_frame(
            &self,
            id: TerminalId,
            change: crate::ports::FrameChange,
        ) -> Result<(), crate::ports::DomainError> {
            self.log("set_frame".into());
            self.inner.set_frame(id, change)
        }
        fn clear_buttons(&self, ids: &[TerminalId]) {
            self.log("clear_buttons".into());
            self.inner.clear_buttons(ids)
        }
        fn opened(&self, id: TerminalId) {
            self.log("opened".into());
            self.inner.opened(id)
        }
        fn update_terminal(
            &self,
            id: TerminalId,
            change: crate::ports::TerminalChange,
        ) -> Result<crate::ports::TerminalRecord, crate::ports::DomainError> {
            self.log("update_terminal".into());
            self.inner.update_terminal(id, change)
        }
        fn remove_terminal(&self, id: TerminalId) -> Result<(), crate::ports::DomainError> {
            self.log("remove_terminal".into());
            self.inner.remove_terminal(id)
        }
        fn delete_terminal(&self, id: TerminalId) -> Result<(), crate::ports::DomainError> {
            self.log("delete_terminal".into());
            self.inner.delete_terminal(id)
        }
        fn forget_terminal(&self, id: TerminalId) {
            self.log("forget_terminal".into());
            self.inner.forget_terminal(id)
        }
        fn changed(&self, id: TerminalId) {
            self.log("changed".into());
            self.inner.changed(id)
        }
        fn set_program_title(&self, id: TerminalId, title: String) {
            self.log(format!("title {title}"));
            self.inner.set_program_title(id, title)
        }
        fn clear_program_title(&self, id: TerminalId) {
            self.log("clear title".into());
            self.inner.clear_program_title(id)
        }
    }

    #[tokio::test]
    async fn program_titles_never_write_the_store() {
        let spy = Arc::new(Spy { inner: Arc::default(), calls: Default::default() });
        let s = spy.clone();
        let f = fake_with(&["p1"], echo(), move |ports, spawner| {
            s.inner.seed_project("p1", "p1", "/".into());
            ports.model = s.inner.clone();
            ports.records = s;
            spawner.grid = Arc::new(|c, r| Box::new(crate::terminal::grid::AlacrittyGrid::new(c, r)) as Box<_>);
        });
        spy.inner.wire(f.fanout.clone(), f.state.live_status());
        let r = crate::router();
        let c = Conn::new(&f.state, owner(), 1);
        let open = json!({"project": "p1", "launch": {"kind": "shell"}, "cols": 80, "rows": 24});
        c.call(&r, &f.state, "terminal.open", open).unwrap();
        c.call(&r, &f.state, "terminal.attach", attach(80, 24)).unwrap();
        let started = std::time::Instant::now();
        // A program that sets its title on every redraw: 40 titles in a burst.
        for n in 1..=40 {
            let data = format!("{}]2;step {n}{}", char::from(0x1b), char::from(0x07));
            c.call(&r, &f.state, "terminal.input", json!({"terminal": 1, "data": data})).unwrap();
        }
        let titles = || -> Vec<String> {
            spy.calls.lock().unwrap().iter().filter_map(|c| c.strip_prefix("title ").map(String::from)).collect()
        };
        for _ in 0..300 {
            if titles().last().map(String::as_str) == Some("step 40") {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        let elapsed = started.elapsed();
        let got = titles();
        assert_eq!(got.last().map(String::as_str), Some("step 40"), "the latest title arrives: {got:?}");
        let budget = 1 + (elapsed.as_millis() / crate::state::TITLE_EVERY.as_millis()) as usize;
        assert!(got.len() <= budget, "{} titles in {elapsed:?}: {got:?}", got.len());
        let calls = spy.calls.lock().unwrap().clone();
        assert!(!calls.iter().any(|c| c == "update_terminal"), "never the stored record: {calls:?}");
        let record = crate::ports::Model::terminal_records(spy.inner.as_ref()).into_iter().next().unwrap();
        assert_eq!(record.title, None, "the stored title is the person's, untouched");
    }

    // ---- rename -----------------------------------------------------------------------------------------------------

    #[tokio::test]
    async fn a_rename_is_stored_and_an_empty_one_goes_back_to_the_default() {
        let (state, _, r) = setup(echo());
        let c = Conn::new(&state, owner(), 1);
        let info = c.call(&r, &state, "terminal.rename", json!({"terminal": 1, "title": "build"})).unwrap();
        assert_eq!((info["title"].clone(), info["run"].clone()), (json!("build"), json!(1)));
        assert_eq!(state.model.terminal_records()[0].title.as_deref(), Some("build"));
        let info = c.call(&r, &state, "terminal.rename", json!({"terminal": 1, "title": "  "})).unwrap();
        assert_ne!(info["title"], json!("build"));
        assert_eq!(state.model.terminal_records()[0].title, None);
        let g = Conn::new(&state, guest(1), 2);
        let refused = g.call(&r, &state, "terminal.rename", json!({"terminal": 1, "title": "mine"})).unwrap_err();
        assert_ne!(refused.code, ErrorCode::Failed, "refused by the grant, not by the handler: {refused:?}");
        assert_eq!(state.model.terminal_records()[0].title, None);
    }

    /// Agent tokens whose next mint, once armed, runs a step first: something that lands while a run is starting.
    #[derive(Default)]
    struct MidStart {
        step: std::sync::Mutex<Option<Box<dyn FnOnce() + Send>>>,
    }

    impl MidStart {
        /// The next mint first calls `method` with `params`, through the router, as another connection.
        fn arm(&self, state: &Arc<State>, method: &'static str, params: Value) {
            let state = state.clone();
            *self.step.lock().unwrap() = Some(Box::new(move || {
                let c = Conn::new(&state, owner(), 9);
                answered_at_once(&c, &state, method, params).expect(method);
            }));
        }
    }

    impl AgentTokens for MidStart {
        fn mint(&self, terminal: TerminalId, _: u32) -> Result<String, String> {
            let step = self.step.lock().unwrap().take();
            if let Some(step) = step {
                step();
            }
            Ok(format!("token-{}", terminal.0))
        }

        fn forget(&self, _: TerminalId, _: u32) {}
    }

    /// Calls a method as the server does, one answered later too (`project.remove`): with nothing to wait for (no
    /// plugin backend served the project) it is done on its first poll, so a step inside a sync hook can call it.
    fn answered_at_once(c: &Conn, state: &Arc<State>, method: &str, params: Value) -> Result<Value, WireError> {
        let ask = crate::router::Ask::default();
        match crate::router().handle(state, &c.caller, method, params, ask).answer {
            crate::router::Answer::Now(out) => out,
            crate::router::Answer::Later { future, .. } => {
                futures_util::FutureExt::now_or_never(future).expect("nothing to wait for").0
            }
        }
    }

    fn mid_start(script: FakeScript) -> (Fake, Arc<MidStart>) {
        let tokens = Arc::new(MidStart::default());
        let t = tokens.clone();
        let f = fake_with(&["p1"], script, move |p, _| p.agent_tokens = t);
        f.state.settings_store.set(SettingChange::CloseOnExit(CloseOnExit::Never)).unwrap(); // the exited view stays
        (f, tokens)
    }

    /// Nothing of tab `id` is left once the close's wait ended: no run in the registry, no record.
    async fn nothing_left(f: &Fake, id: TerminalId) {
        for _ in 0..200 {
            if f.state.terminal(id).is_none() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        let run = f.state.terminal(id).map(|l| l.run);
        let record = f.state.model.terminal_records().iter().any(|r| r.id == id);
        assert_eq!((run, record), (None, false), "the registry's run, whether the record is there");
    }

    /// A stopped tab (a command restored at start), for Run again.
    async fn stopped(f: &Fake) -> TerminalId {
        let id = f.state.records.create_tab(&p1(), cat(), None, &owner()).unwrap().id;
        f.state.restore().await;
        assert_eq!(f.state.live_status().status(id), (1, TabState::Stopped));
        id
    }

    #[tokio::test]
    async fn a_close_during_run_again_wins() {
        let (f, tokens) = mid_start(FakeScript { exit: Some(Some(0)), ..FakeScript::default() });
        let r = crate::router();
        let c = Conn::new(&f.state, owner(), 1);
        let open = json!({"project": "p1", "launch": {"kind": "command", "argv": ["true"]}, "cols": 80, "rows": 24});
        c.call(&r, &f.state, "terminal.open", open).unwrap();
        until_exited(&f, TerminalId(1)).await;
        tokens.arm(&f.state, "terminal.close", json!({"terminal": 1}));
        failed(restart(&c, &r, &f, TerminalId(1)).unwrap_err(), "terminal closed");
        nothing_left(&f, TerminalId(1)).await;
    }

    #[tokio::test]
    async fn a_close_of_a_stopped_tab_during_run_again_wins() {
        let (f, tokens) = mid_start(echo());
        let id = stopped(&f).await;
        let r = crate::router();
        let c = Conn::new(&f.state, owner(), 1);
        tokens.arm(&f.state, "terminal.close", json!({"terminal": id.0}));
        failed(restart(&c, &r, &f, id).unwrap_err(), "terminal closed");
        nothing_left(&f, id).await;
        assert_eq!((f.log.spawns().len(), f.log.kills()), (1, 1), "the program started was killed");
    }

    #[tokio::test]
    async fn a_project_removal_during_an_open_leaves_nothing_running() {
        let (f, tokens) = mid_start(echo());
        let r = crate::router();
        let c = Conn::new(&f.state, owner(), 1);
        tokens.arm(&f.state, "project.remove", json!({"project": "p1"}));
        let open = json!({"project": "p1", "launch": {"kind": "shell"}, "cols": 80, "rows": 24});
        failed(c.call(&r, &f.state, "terminal.open", open).unwrap_err(), "terminal closed");
        nothing_left(&f, TerminalId(1)).await;
        assert_eq!((f.log.spawns().len(), f.log.kills()), (1, 1), "the program started was killed");
    }

    #[tokio::test]
    async fn a_project_removal_during_run_again_leaves_nothing_running() {
        let (f, tokens) = mid_start(echo());
        let id = stopped(&f).await;
        let r = crate::router();
        let c = Conn::new(&f.state, owner(), 1);
        tokens.arm(&f.state, "project.remove", json!({"project": "p1"}));
        failed(restart(&c, &r, &f, id).unwrap_err(), "terminal closed");
        nothing_left(&f, id).await;
        assert_eq!((f.log.spawns().len(), f.log.kills()), (1, 1), "the program started was killed");
    }

    // ---- a failed delete changes nothing ---------------------------------------------------------------------------

    /// A state over a real store (SQLite in memory) whose commits a test can make fail, with one project on a
    /// temporary folder.
    fn over_sqlite(
        script: FakeScript,
    ) -> (Fake, Arc<crate::domain::SqlDomains>, agentloft_protocol::ProjectId, tempfile::TempDir) {
        let d = Arc::new(crate::domain::SqlDomains::memory(Arc::new(crate::ports::SystemClock)).unwrap());
        let ports = d.clone();
        let f = fake_with(&[], script, move |p, _| {
            p.model = ports.clone();
            p.records = ports.clone();
            p.project_store = ports.clone();
            p.layouts = ports.clone();
            p.settings_store = ports;
        });
        // Its events reach the connections that join the fake's fan-out.
        d.wire(f.fanout.clone(), f.state.live_status());
        let root = tempfile::tempdir().unwrap();
        let project = crate::ports::Projects::add(d.as_ref(), root.path().to_path_buf()).unwrap().id;
        (f, d, project, root)
    }

    fn open_in(c: &Conn, r: &crate::router::Router<State>, f: &Fake, project: &str, launch: Value) -> TerminalId {
        let open = json!({"project": project, "launch": launch, "cols": 80, "rows": 24});
        let id = c.call(r, &f.state, "terminal.open", open).unwrap()["terminal"].as_u64().unwrap();
        TerminalId(u32::try_from(id).unwrap())
    }

    #[tokio::test]
    async fn a_close_whose_delete_fails_leaves_the_tab_running() {
        let (f, d, p, _root) = over_sqlite(echo());
        let r = crate::router();
        let c = Conn::new(&f.state, Identity::LocalShell, 1);
        let id = open_in(&c, &r, &f, &p.0, json!({"kind": "shell"}));
        d.store().fail_commits(true);
        let e = c.call(&r, &f.state, "terminal.close", json!({"terminal": id.0})).unwrap_err();
        assert_eq!(e.code, ErrorCode::Failed, "the person sees the error: {}", e.message);
        assert!(!e.message.starts_with("Store("), "the store's words, not a debug print: {}", e.message);
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        assert_eq!((f.log.kills(), f.state.live_status().status(id)), (0, (1, TabState::Running)), "still running");
        assert!(f.state.terminal(id).is_some_and(|l| !l.is_closing()));
        assert!(f.state.model.terminal_records().iter().any(|t| t.id == id), "the tab is still there");
        d.store().fail_commits(false);
        c.call(&r, &f.state, "terminal.close", json!({"terminal": id.0})).unwrap();
        nothing_left(&f, id).await;
        assert_eq!(f.log.kills(), 1);
    }

    #[tokio::test]
    async fn a_stopped_tab_whose_delete_fails_stays_stopped() {
        let (f, d, p, _root) = over_sqlite(echo());
        let id = f.state.records.create_tab(&p, cat(), None, &owner()).unwrap().id;
        f.state.restore().await;
        let r = crate::router();
        let c = Conn::new(&f.state, Identity::LocalShell, 1);
        d.store().fail_commits(true);
        let e = c.call(&r, &f.state, "terminal.close", json!({"terminal": id.0})).unwrap_err();
        assert_eq!(e.code, ErrorCode::Failed, "{}", e.message);
        assert_eq!(f.state.live_status().status(id), (1, TabState::Stopped));
        assert!(f.state.model.terminal_records().iter().any(|t| t.id == id));
        d.store().fail_commits(false);
        c.call(&r, &f.state, "terminal.close", json!({"terminal": id.0})).unwrap();
        nothing_left(&f, id).await;
    }

    #[tokio::test]
    async fn a_project_removal_whose_delete_fails_leaves_its_tabs() {
        let (f, d, p, _root) = over_sqlite(echo());
        let stopped = f.state.records.create_tab(&p, cat(), None, &owner()).unwrap().id;
        f.state.restore().await;
        let r = crate::router();
        let c = Conn::new(&f.state, Identity::LocalShell, 1);
        let running = open_in(&c, &r, &f, &p.0, json!({"kind": "shell"}));
        d.store().fail_commits(true);
        let e = answered_at_once(&c, &f.state, "project.remove", json!({"project": p.0})).unwrap_err();
        assert_eq!(e.code, ErrorCode::Failed, "{}", e.message);
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        assert_eq!(f.log.kills(), 0, "nothing was killed");
        assert_eq!(f.state.live_status().status(running), (1, TabState::Running));
        assert!(f.state.terminal(running).is_some_and(|l| !l.is_closing()));
        assert_eq!(f.state.live_status().status(stopped), (1, TabState::Stopped));
        assert!(f.state.model.project(&p).is_some(), "the project is back");
        d.store().fail_commits(false);
        answered_at_once(&c, &f.state, "project.remove", json!({"project": p.0})).unwrap();
        nothing_left(&f, running).await;
        assert_eq!(f.log.kills(), 1);
    }

    #[tokio::test]
    async fn an_exit_whose_delete_fails_keeps_the_exited_tab() {
        let script = FakeScript { output: vec![b"bye".to_vec()], wait_for_input: true, exit: Some(Some(0)), ..echo() };
        let (f, d, p, _root) = over_sqlite(script);
        let r = crate::router();
        let mut c = Conn::new(&f.state, Identity::LocalShell, 1).join(&f.fanout);
        let id = open_in(&c, &r, &f, &p.0, json!({"kind": "command", "argv": ["make"]}));
        c.call(&r, &f.state, "terminal.attach", json!({"terminal": id.0, "cols": 80, "rows": 24})).unwrap();
        d.store().fail_commits(true); // the close-on-exit's delete fails
        c.call(&r, &f.state, "terminal.input", json!({"terminal": id.0, "data": "exit\r"})).unwrap();
        c.until(is_exit).await;
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        assert_eq!(
            f.state.live_status().status(id),
            (1, TabState::Exited { code: Some(0), closed: false }),
            "the exited view stays"
        );
        assert!(f.state.model.terminal_records().iter().any(|t| t.id == id));
        d.store().fail_commits(false);
        c.call(&r, &f.state, "terminal.close", json!({"terminal": id.0})).unwrap();
        nothing_left(&f, id).await;
    }

    #[tokio::test]
    async fn run_again_forgets_the_earlier_programs_title() {
        let f = fake(&["p1"], FakeScript { exit: Some(Some(0)), ..FakeScript::default() });
        f.state.settings_store.set(SettingChange::CloseOnExit(CloseOnExit::Never)).unwrap(); // the exited view stays
        let r = crate::router();
        let c = Conn::new(&f.state, owner(), 1);
        let open = json!({"project": "p1", "launch": {"kind": "command", "argv": ["true"]}, "cols": 80, "rows": 24});
        c.call(&r, &f.state, "terminal.open", open).unwrap();
        until_exited(&f, TerminalId(1)).await;
        f.state.records.set_program_title(TerminalId(1), "vim notes.md".into());
        assert_eq!(f.state.tab(TerminalId(1)).unwrap().title, "vim notes.md");
        let info = restart(&c, &r, &f, TerminalId(1)).unwrap();
        assert_eq!(info["title"], "true", "the new run starts with the tab's own title");
        assert_eq!(f.state.tab(TerminalId(1)).unwrap().title, "true");
    }

    #[tokio::test]
    async fn a_fit_on_an_exited_tab_reaches_the_other_viewers() {
        let f = fake(&["p1"], FakeScript { exit: Some(Some(0)), ..FakeScript::default() });
        f.state.settings_store.set(SettingChange::CloseOnExit(CloseOnExit::Never)).unwrap(); // the exited view stays
        let r = crate::router();
        let mut a = Conn::new(&f.state, owner(), 1);
        let mut b = Conn::new(&f.state, owner(), 2);
        let open = json!({"project": "p1", "launch": {"kind": "command", "argv": ["true"]}, "cols": 80, "rows": 24});
        a.call(&r, &f.state, "terminal.open", open).unwrap();
        until_exited(&f, TerminalId(1)).await;
        a.call(&r, &f.state, "terminal.attach", attach(80, 24)).unwrap();
        b.call(&r, &f.state, "terminal.attach", attach(100, 30)).unwrap();
        a.until(|g| matches!(g, Got::Snapshot { .. })).await;
        b.until(|g| matches!(g, Got::Snapshot { .. })).await;
        let fit = b.call(&r, &f.state, "terminal.fit", json!({"terminal": 1})).unwrap();
        assert_eq!((fit["cols"].clone(), fit["rows"].clone()), (json!(100), json!(30)));
        let resized =
            |g: &Got| matches!(g, Got::Event { topic, data, .. } if topic == "terminal.size" && data["cols"] == 100);
        let told = tokio::time::timeout(std::time::Duration::from_secs(2), a.until(resized)).await;
        let Ok(Got::Event { data, .. }) = told else { panic!("the other viewer was never told the new size") };
        assert_eq!(data, json!({"terminal": 1, "cols": 100, "rows": 30, "owner": 2}));
    }

    // ---- a tab digesting output holds up nobody else ----------------------------------------------------------------

    /// A grid that takes its time over output holding `!`: a tab digesting hostile output, under its terminal's lock.
    struct SlowGrid(crate::terminal::fake::ReplayGrid);

    /// How long a [`SlowGrid`] digests a `!`.
    const DIGEST: std::time::Duration = std::time::Duration::from_millis(1500);

    impl crate::terminal::Grid for SlowGrid {
        fn feed(&mut self, bytes: &[u8]) -> Vec<u8> {
            if bytes.contains(&b'!') {
                std::thread::sleep(DIGEST);
            }
            self.0.feed(bytes)
        }
        fn snapshot(&mut self) -> Vec<u8> {
            self.0.snapshot()
        }
        fn resize(&mut self, cols: u16, rows: u16) {
            self.0.resize(cols, rows);
        }
        fn size(&self) -> (u16, u16) {
            self.0.size()
        }
        fn reset(&mut self) {
            self.0.reset();
        }
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_viewer_waiting_on_a_digesting_tab_never_holds_up_state_sync() {
        let f = fake_with(&["p1"], echo(), |_, spawner| {
            spawner.grid = Arc::new(|c, r| Box::new(SlowGrid(crate::terminal::fake::ReplayGrid::new(c, r))));
        });
        let r = crate::router();
        let c = Conn::new(&f.state, owner(), 1);
        let open = json!({"project": "p1", "launch": {"kind": "shell"}, "cols": 80, "rows": 24});
        c.call(&r, &f.state, "terminal.open", open).unwrap();
        c.call(&r, &f.state, "terminal.attach", attach(80, 24)).unwrap();
        c.call(&r, &f.state, "terminal.input", json!({"terminal": 1, "data": "!"})).unwrap();
        tokio::time::sleep(std::time::Duration::from_millis(100)).await; // the digest has begun
        // Another viewer attaches meanwhile, and waits for the terminal (handlers block, so on a thread of its own).
        let state = f.state.clone();
        let attaching = tokio::task::spawn_blocking(move || {
            Conn::new(&state, owner(), 2).call(&crate::router(), &state, "terminal.attach", attach(80, 24)).map(drop)
        });
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        let started = std::time::Instant::now();
        c.call(&r, &f.state, "state.sync", json!({})).unwrap();
        let took = started.elapsed();
        assert!(took < std::time::Duration::from_millis(50), "state.sync took {took:?}");
        attaching.await.unwrap().unwrap();
    }

    #[tokio::test]
    async fn run_again_during_a_close_starts_nothing() {
        let f = fake(&["p1"], FakeScript { exit: Some(Some(0)), ..FakeScript::default() });
        f.state
            .settings_store
            .set(agentloft_protocol::SettingChange::CloseOnExit(agentloft_protocol::CloseOnExit::Never))
            .unwrap(); // the exited view stays
        let r = crate::router();
        let c = Conn::new(&f.state, owner(), 1);
        let open = json!({"project": "p1", "launch": {"kind": "command", "argv": ["true"]}, "cols": 80, "rows": 24});
        c.call(&r, &f.state, "terminal.open", open).unwrap();
        until_exited(&f, TerminalId(1)).await;
        let closing = f.state.terminal(TerminalId(1)).unwrap();
        // The close has started; its end (the removal) has not run yet.
        assert!(closing.close());
        failed(restart(&c, &r, &f, TerminalId(1)).unwrap_err(), "terminal closed");
        assert_eq!(f.log.spawns().len(), 1, "no second process");
        let terminals = f.state.terminals.clone();
        closing.finish_close(&terminals, tokio::time::Instant::now() + std::time::Duration::from_secs(1), || {}).await;
        assert!(f.state.terminal(TerminalId(1)).is_none());
    }

    #[tokio::test]
    async fn a_close_ending_after_run_again_leaves_the_new_run() {
        let f = fake(&["p1"], FakeScript { exit: Some(Some(0)), ..FakeScript::default() });
        f.state
            .settings_store
            .set(agentloft_protocol::SettingChange::CloseOnExit(agentloft_protocol::CloseOnExit::Never))
            .unwrap(); // the exited view stays
        let r = crate::router();
        let c = Conn::new(&f.state, owner(), 1);
        let open = json!({"project": "p1", "launch": {"kind": "command", "argv": ["true"]}, "cols": 80, "rows": 24});
        c.call(&r, &f.state, "terminal.open", open).unwrap();
        until_exited(&f, TerminalId(1)).await;
        let old = f.state.terminal(TerminalId(1)).unwrap();
        restart(&c, &r, &f, TerminalId(1)).unwrap();
        // The earlier run's close ends late: it must not take the new run out of the registry.
        let terminals = f.state.terminals.clone();
        old.finish_close(&terminals, tokio::time::Instant::now() + std::time::Duration::from_secs(1), || {}).await;
        assert_eq!(f.state.terminal(TerminalId(1)).map(|l| l.run), Some(2));
    }

    #[tokio::test]
    async fn the_agent_token_reaches_a_real_program() {
        let tokens = Arc::new(Tokens::default());
        let t = tokens.clone();
        let f = fake_with(&["p1"], FakeScript::default(), move |p, spawner| {
            p.agent_tokens = t;
            spawner.backend = Some(Arc::new(crate::terminal::pty::PortablePtyBackend));
            spawner.grid = Arc::new(|c, r| Box::new(crate::terminal::grid::AlacrittyGrid::new(c, r)) as Box<_>);
        });
        let r = crate::router();
        let mut c = Conn::new(&f.state, owner(), 1);
        let argv = json!(["/bin/sh", "-c", "echo \"tok=$AGENTLOFT_TOKEN.\"; exec /bin/sleep 5"]);
        let open = json!({"project": "p1", "launch": {"kind": "command", "argv": argv}, "cols": 80, "rows": 24});
        c.call(&r, &f.state, "terminal.open", open).unwrap();
        c.call(&r, &f.state, "terminal.attach", attach(80, 24)).unwrap();
        let mut seen = String::new();
        let found = tokio::time::timeout(std::time::Duration::from_secs(10), async {
            loop {
                match c.next().await {
                    Got::Output { bytes, .. } | Got::Snapshot { bytes, .. } => {
                        seen.push_str(&String::from_utf8_lossy(&bytes))
                    }
                    _ => {}
                }
                if seen.contains("tok=token-1.") {
                    return;
                }
            }
        })
        .await;
        let closing = f.state.terminal(TerminalId(1)).unwrap();
        closing.close();
        assert!(found.is_ok(), "the program printed {seen:?}");
    }

    #[tokio::test]
    async fn an_owner_back_with_new_colours_gives_them() {
        let f = answering(echo());
        let r = crate::router();
        let a = Conn::new(&f.state, owner(), 1);
        let b = Conn::new(&f.state, owner(), 2);
        let open = json!({"project": "p1", "launch": {"kind": "shell"}, "cols": 80, "rows": 24});
        a.call(&r, &f.state, "terminal.open", open).unwrap();
        for c in [&a, &b] {
            c.call(&r, &f.state, "terminal.attach", attach(80, 24)).unwrap();
        }
        a.call(&r, &f.state, "client.appearance", appearance("#102030")).unwrap();
        type_query(&a, &r, &f);
        until_answered(&f, "1010/2020/3030", 1).await;
        // `b` reported no colours: it takes the size, the tab keeps `a`'s.
        type_query(&b, &r, &f);
        until_answered(&f, "1010/2020/3030", 2).await;
        // `a` changed its theme while `b` owned the size, then types again.
        b.call(&r, &f.state, "terminal.detach", json!({"terminal": 1})).unwrap();
        f.state
            .set_appearance(a.id(), crate::terminal::queries::Colours::parse("#ffffff", "#708090", "#ffffff").unwrap());
        type_query(&a, &r, &f);
        until_answered(&f, "7070/8080/9090", 1).await;
    }
}
