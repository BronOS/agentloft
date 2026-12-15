//! Dispatch: the one enforcement point (foundations §2). A handler is registered per [`Method`] type, so its
//! capability and target come from the protocol declaration, never from the handler; every call parses the
//! params, reads the target, resolves it in the daemon's state, checks the grant, and only then runs the handler.

use std::collections::HashMap;
use std::sync::Mutex;

use agentloft_protocol::{ErrorCode, Method, WireError, all_methods};
use serde_json::Value;

use crate::access::{Principal, Resolve, allows};
use crate::outbox::Outbox;

/// A connection's id, minted by the daemon at `hello` and never reused within its life.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct ConnectionId(pub u32);

/// Who is calling, as a handler sees it: the principal the connection authenticated as, the connection, and its
/// outbox (for frames and events that follow a response).
pub struct Caller {
    pub principal: Principal,
    pub connection: ConnectionId,
    pub outbox: Outbox,
    after: Mutex<Vec<Box<dyn FnOnce() + Send>>>,
}

impl Caller {
    pub fn new(principal: Principal, connection: ConnectionId, outbox: Outbox) -> Caller {
        Caller { principal, connection, outbox, after: Mutex::new(Vec::new()) }
    }

    /// Runs `f` right after the current request's response is queued, so whatever `f` queues (an attach's snapshot
    /// frame) reaches the client after the response. Dropped unrun if the response could not be queued.
    pub fn after_response(&self, f: impl FnOnce() + Send + 'static) {
        self.after.lock().expect("caller lock").push(Box::new(f));
    }

    /// The server calls this once the response is queued.
    pub(crate) fn run_after_response(&self) {
        let pending = std::mem::take(&mut *self.after.lock().expect("caller lock"));
        for f in pending {
            f();
        }
    }

    /// The server calls this when the response could not be queued.
    pub(crate) fn drop_after_response(&self) {
        self.after.lock().expect("caller lock").clear();
    }
}

/// A handler's failure: `failed` with a message by default (`Err("…")?` or `Err(format!(…))`), or any wire error
/// (`HandlerError::bad_params`).
#[derive(Debug, Clone)]
pub struct HandlerError(pub WireError);

impl HandlerError {
    pub fn failed(message: impl Into<String>) -> Self {
        HandlerError(wire(ErrorCode::Failed, message))
    }

    pub fn bad_params(message: impl Into<String>) -> Self {
        HandlerError(wire(ErrorCode::BadParams, message))
    }
}

impl From<String> for HandlerError {
    fn from(message: String) -> Self {
        HandlerError::failed(message)
    }
}

impl From<&str> for HandlerError {
    fn from(message: &str) -> Self {
        HandlerError::failed(message)
    }
}

impl From<WireError> for HandlerError {
    fn from(error: WireError) -> Self {
        HandlerError(error)
    }
}

type Entry<S> = Box<dyn Fn(&S, &Caller, Value) -> Result<Value, WireError> + Send + Sync>;

pub struct Router<S> {
    entries: HashMap<&'static str, Entry<S>>,
}

fn wire(code: ErrorCode, message: impl Into<String>) -> WireError {
    WireError { code, message: message.into() }
}

impl<S> Default for Router<S> {
    fn default() -> Self {
        Router { entries: HashMap::new() }
    }
}

impl<S: Resolve + 'static> Router<S> {
    /// Registers the handler of `M`. A second handler for the same method is a programming error.
    pub fn add<M: Method + 'static>(
        &mut self,
        handler: impl Fn(&S, &Caller, M::Params) -> Result<M::Result, HandlerError> + Send + Sync + 'static,
    ) {
        let entry: Entry<S> = Box::new(move |state, caller, params| {
            // Params first: the target the grant is checked against is read out of them.
            let params: M::Params =
                serde_json::from_value(params).map_err(|e| wire(ErrorCode::BadParams, e.to_string()))?;
            let target = M::target(&params);
            // An unknown target and one the caller may not touch get the same refusal, word for word: the answer
            // must not tell a caller what exists.
            let resolved = state.resolve(&target);
            if !resolved.as_ref().is_some_and(|r| allows(&caller.principal, M::CAPABILITY, r)) {
                // Every refused call is audited (foundations §2); the skeleton's access log is stderr.
                eprintln!(
                    "access: refused {} ({}) for {:?} on {:?} ({})",
                    M::NAME,
                    M::CAPABILITY.name(),
                    caller.principal,
                    target,
                    if resolved.is_some() { "exists" } else { "unknown" }
                );
                return Err(wire(ErrorCode::Refused, format!("{} requires {}", M::NAME, M::CAPABILITY.name())));
            }
            let result = handler(state, caller, params).map_err(|e| e.0)?;
            serde_json::to_value(result).map_err(|e| wire(ErrorCode::Failed, e.to_string()))
        });
        let previous = self.entries.insert(M::NAME, entry);
        assert!(previous.is_none(), "two handlers for {}", M::NAME);
    }

    /// The protocol methods that have no handler. The daemon refuses to start unless this is empty, so a
    /// method added to the protocol cannot ship unanswered.
    pub fn missing(&self) -> Vec<&'static str> {
        all_methods().into_iter().map(|m| m.name).filter(|n| !self.entries.contains_key(n)).collect()
    }

    pub fn dispatch(&self, state: &S, caller: &Caller, method: &str, params: Value) -> Result<Value, WireError> {
        match self.entries.get(method) {
            Some(entry) => entry(state, caller, params),
            None => Err(wire(ErrorCode::UnknownMethod, format!("no method {method}"))),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::outbox::Limits;
    use crate::state::State;
    use crate::terminal::fake::FakeScript;
    use agentloft_protocol::{
        Empty, Ping, PingResult, ProjectId, ProjectRename, ProjectRenameResult, ServerMessage, TerminalAttach,
        TerminalAttachResult, TerminalClose, TerminalId, TerminalInput, TerminalOpen, TerminalOpenResult,
    };
    use serde_json::json;
    use std::sync::Arc;

    fn router() -> Router<State> {
        let mut r = Router::default();
        r.add::<Ping>(|_, _, _| Ok(PingResult { protocol: 1 }));
        r.add::<ProjectRename>(|_, _, p| Ok(ProjectRenameResult { project: p.project, name: p.name }));
        r.add::<TerminalOpen>(|_, _, _| Ok(TerminalOpenResult { terminal: TerminalId(1) }));
        r.add::<TerminalClose>(|_, _, _| Ok(Empty {}));
        r.add::<TerminalAttach>(|_, _, _| Ok(TerminalAttachResult { cols: 80, rows: 24, chunk: 0, owner: None }));
        r.add::<TerminalInput>(|_, _, _| Ok(Empty {}));
        r
    }

    /// Projects p1 and p2, terminal 1 in p1 and terminal 2 in p2 (fake programs).
    fn state() -> Arc<State> {
        let (s, _) = crate::state::fake_state(&["p1", "p2"], FakeScript::default());
        assert_eq!(s.open(&ProjectId("p1".into()), None, 80, 24), Ok(TerminalId(1)));
        assert_eq!(s.open(&ProjectId("p2".into()), None, 80, 24), Ok(TerminalId(2)));
        s
    }

    fn caller(state: &Arc<State>, who: Principal) -> Caller {
        let outbox = Outbox::new(who.clone(), state.clone(), Limits::default());
        Caller::new(who, ConnectionId(1), outbox)
    }

    fn guest(write: bool) -> Principal {
        Principal::Guest { project: ProjectId("p1".into()), write }
    }

    /// The error a client would read, as bytes on the wire.
    fn on_the_wire(error: WireError) -> String {
        serde_json::to_string(&ServerMessage::Error { id: Some(1), error }).unwrap()
    }

    #[tokio::test]
    async fn a_complete_router_misses_nothing() {
        assert!(crate::router().missing().is_empty());
        let mut partial: Router<State> = Router::default();
        partial.add::<Ping>(|_, _, _| Ok(PingResult { protocol: 1 }));
        assert!(partial.missing().contains(&"project.rename"));
        assert!(!partial.missing().contains(&"system.ping"));
    }

    #[tokio::test]
    async fn refused_before_the_handler_runs() {
        let s = state();
        let mut r: Router<State> = Router::default();
        r.add::<ProjectRename>(|_, _, _| panic!("the handler ran for a refused caller"));
        r.add::<TerminalInput>(|_, _, _| panic!("the handler ran for a refused caller"));
        let c = caller(&s, guest(true));
        let err = r.dispatch(&s, &c, "project.rename", json!({"project": "p1", "name": "x"})).unwrap_err();
        assert_eq!(err.code, ErrorCode::Refused);
        let c = caller(&s, guest(false));
        let err = r.dispatch(&s, &c, "terminal.input", json!({"terminal": 1, "data": "x"})).unwrap_err();
        assert_eq!(err.code, ErrorCode::Refused, "a read guest's input");
    }

    #[tokio::test]
    async fn bad_params_and_unknown_methods_are_answered() {
        let s = state();
        let c = caller(&s, Principal::Owner);
        let err = router().dispatch(&s, &c, "project.rename", json!({"name": 3})).unwrap_err();
        assert_eq!(err.code, ErrorCode::BadParams);
        let err = router().dispatch(&s, &c, "project.delete", json!({})).unwrap_err();
        assert_eq!(err.code, ErrorCode::UnknownMethod);
    }

    #[tokio::test]
    async fn the_owner_is_served() {
        let s = state();
        let c = caller(&s, Principal::Owner);
        let out = router().dispatch(&s, &c, "project.rename", json!({"project": "p1", "name": "x"}));
        assert_eq!(out.unwrap(), json!({"project": "p1", "name": "x"}));
        let out = router().dispatch(&s, &c, "terminal.attach", json!({"terminal": 2, "cols": 80, "rows": 24}));
        assert_eq!(out.unwrap(), json!({"cols": 80, "rows": 24, "chunk": 0, "owner": null}));
    }

    #[tokio::test]
    async fn an_unknown_project_is_refused_even_for_the_owner() {
        let s = state();
        let c = caller(&s, Principal::Owner);
        let err = router().dispatch(&s, &c, "project.rename", json!({"project": "nope", "name": "x"})).unwrap_err();
        assert_eq!(err.code, ErrorCode::Refused);
        let err = router()
            .dispatch(&s, &c, "terminal.open", json!({"project": "nope", "argv": null, "cols": 80, "rows": 24}))
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::Refused);
    }

    /// A guest learns nothing from the difference between a terminal that does not exist and one of another
    /// project: the error is the same, byte for byte, for every terminal method.
    #[tokio::test]
    async fn an_unknown_terminal_and_a_foreign_one_answer_identically() {
        let s = state();
        let r = router();
        for who in [guest(false), guest(true)] {
            let c = caller(&s, who.clone());
            for (method, params) in [
                ("terminal.attach", json!({"cols": 80, "rows": 24})),
                ("terminal.input", json!({"data": "x"})),
                ("terminal.close", json!({})),
            ] {
                let with = |id: u32| {
                    let mut p = params.clone();
                    p["terminal"] = json!(id);
                    p
                };
                let foreign = r.dispatch(&s, &c, method, with(2)).unwrap_err();
                let unknown = r.dispatch(&s, &c, method, with(99)).unwrap_err();
                assert_eq!(foreign.code, ErrorCode::Refused, "{who:?} {method}");
                assert_eq!(on_the_wire(foreign), on_the_wire(unknown), "{who:?} {method}");
            }
        }
    }

    #[tokio::test]
    async fn an_unknown_terminal_is_refused_even_for_the_owner() {
        let s = state();
        let c = caller(&s, Principal::Owner);
        let r = router();
        for (method, params) in [
            ("terminal.attach", json!({"terminal": 99, "cols": 80, "rows": 24})),
            ("terminal.input", json!({"terminal": 99, "data": "x"})),
            ("terminal.close", json!({"terminal": 99})),
        ] {
            assert_eq!(r.dispatch(&s, &c, method, params).unwrap_err().code, ErrorCode::Refused, "{method}");
        }
    }

    #[tokio::test]
    async fn an_unknown_project_and_a_foreign_one_answer_identically() {
        let s = state();
        let r = router();
        for who in [guest(false), guest(true)] {
            let c = caller(&s, who.clone());
            let open = |p: &str| json!({"project": p, "argv": null, "cols": 80, "rows": 24});
            let foreign = r.dispatch(&s, &c, "terminal.open", open("p2")).unwrap_err();
            let unknown = r.dispatch(&s, &c, "terminal.open", open("nope")).unwrap_err();
            assert_eq!(on_the_wire(foreign), on_the_wire(unknown), "{who:?} open");
            let rename = |p: &str| json!({"project": p, "name": "x"});
            let foreign = r.dispatch(&s, &c, "project.rename", rename("p2")).unwrap_err();
            let unknown = r.dispatch(&s, &c, "project.rename", rename("nope")).unwrap_err();
            assert_eq!(on_the_wire(foreign), on_the_wire(unknown), "{who:?} rename");
        }
    }

    #[tokio::test]
    async fn a_handler_may_answer_any_wire_error() {
        let s = state();
        let mut r: Router<State> = Router::default();
        r.add::<TerminalInput>(|_, _, _| Err(HandlerError::bad_params("data is over 64 KiB")));
        r.add::<TerminalClose>(|_, _, _| Err("no such thing".into()));
        let c = caller(&s, Principal::Owner);
        let err = r.dispatch(&s, &c, "terminal.input", json!({"terminal": 1, "data": "x"})).unwrap_err();
        assert_eq!(err.code, ErrorCode::BadParams);
        let err = r.dispatch(&s, &c, "terminal.close", json!({"terminal": 1})).unwrap_err();
        assert_eq!((err.code, err.message.as_str()), (ErrorCode::Failed, "no such thing"));
    }

    #[tokio::test]
    async fn after_response_runs_once_and_drops_on_failure() {
        let s = state();
        let c = caller(&s, Principal::Owner);
        let hits = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let h = hits.clone();
        c.after_response(move || {
            h.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        });
        c.run_after_response();
        c.run_after_response();
        assert_eq!(hits.load(std::sync::atomic::Ordering::SeqCst), 1);
        let h = hits.clone();
        c.after_response(move || {
            h.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        });
        c.drop_after_response();
        c.run_after_response();
        assert_eq!(hits.load(std::sync::atomic::Ordering::SeqCst), 1);
    }
}
