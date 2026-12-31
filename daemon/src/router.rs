//! Dispatch: the one enforcement point (foundations §2). A handler is registered per [`Method`] type, so its
//! capability and target come from the protocol declaration, never from the handler; every call parses the
//! params, looks up the caller's live grant (none: refused, nobody), reads the target, resolves it in the daemon's
//! state, checks the grant rule, and only then runs the handler.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use agentloft_protocol::generate::{is_plugin_child_method, is_plugin_method};
use agentloft_protocol::{CallFrom, CallId, ErrorCode, Method, Target, WireError, all_methods};
use futures_util::future::{AbortHandle, BoxFuture};
use serde_json::Value;
use tokio::time::Instant;

use crate::access::{Identity, Lookup, allows};
use crate::outbox::Outbox;

/// Work left for after an answer is queued.
pub type Afters = Vec<Box<dyn FnOnce() + Send>>;

/// The most deferred calls one connection may have waiting; one more is `limited`.
pub const MAX_IN_FLIGHT: usize = 64;

/// What a request asks besides its method and params: the pending call it acts for (`for`), and how long its caller
/// waits (`timeoutMs`).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Ask {
    pub cause: Option<u32>,
    pub timeout_ms: Option<u32>,
}

/// A deferred method's time limit: what a call gets when it asks for nothing, and the most it may ask for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Limit {
    pub default: Duration,
    pub max: Duration,
}

impl Limit {
    /// Every deferred method's unless it says otherwise: 10 s, at most 60 s.
    pub const DEFAULT: Limit = Limit { default: Duration::from_secs(10), max: Duration::from_secs(60) };

    /// A method that takes longer (signing in, fetching a package): `secs` when a call asks for nothing, and a call
    /// may ask for up to the 60 s of [`Limit::DEFAULT`], or `secs` when that is longer.
    pub const fn taking(secs: u64) -> Limit {
        let most = if secs > 60 { secs } else { 60 };
        Limit { default: Duration::from_secs(secs), max: Duration::from_secs(most) }
    }

    /// The time a call gets: its `timeoutMs` if it gave one, which may not pass the most.
    fn of(self, ask: Ask) -> Result<Duration, WireError> {
        match ask.timeout_ms.map(|ms| Duration::from_millis(ms.into())) {
            None => Ok(self.default),
            Some(asked) if asked <= self.max && !asked.is_zero() => Ok(asked),
            Some(_) => Err(wire(ErrorCode::BadParams, format!("timeoutMs is 1 to {}", self.max.as_millis()))),
        }
    }
}

/// How a request is answered: now, or by a future the connection awaits beside its other requests, until its
/// deadline. The future yields the answer and the work its handler left for after it.
pub enum Answer {
    Now(Result<Value, WireError>),
    Later { deadline: Instant, future: BoxFuture<'static, (Result<Value, WireError>, Afters)> },
}

/// A request's answer and the work its handler left for after the answer is queued (only on success).
pub struct Dispatched {
    pub answer: Answer,
    pub after: Afters,
}

/// A deferred handler's view of its call: who, from where, for whom, and until when.
pub struct Call {
    pub identity: Identity,
    pub connection: ConnectionId,
    pub outbox: Outbox,
    /// The pending call this request acts for (its `for`), when it named one.
    pub cause: Option<CallFrom>,
    /// Which one that is.
    pub cause_call: Option<CallId>,
    pub deadline: Instant,
    after: Arc<Mutex<Afters>>,
    by_ticket: bool,
}

impl Call {
    /// Whether this call's connection signed in by a window ticket (as [`Caller::is_by_ticket`]).
    pub fn is_by_ticket(&self) -> bool {
        self.by_ticket
    }

    /// Runs `f` right after this call's answer is queued, if it succeeded.
    pub fn after_response(&self, f: impl FnOnce() + Send + 'static) {
        self.after.lock().expect("call lock").push(Box::new(f));
    }
}

/// A connection's id, minted by the daemon at `hello` and never reused within its life.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct ConnectionId(pub u32);

/// Who is calling, as a handler sees it: the identity the connection authenticated as (its rights are looked up per
/// call), the connection, and its outbox (for frames and events that follow a response).
pub struct Caller {
    pub identity: Identity,
    pub connection: ConnectionId,
    pub outbox: Outbox,
    /// Signed in by a desktop window's one-time ticket: widening from here needs the person's approval.
    ticket: bool,
    after: Mutex<Afters>,
    /// The cause of the request being handled (its `for`), set for the handler's run only.
    cause: Mutex<Option<CallFrom>>,
    /// Which call that is.
    cause_call: Mutex<Option<CallId>>,
    /// This connection's deferred calls still waiting, by request id: `cancel` ends one.
    waiting: Mutex<HashMap<u32, AbortHandle>>,
}

impl Caller {
    pub fn new(identity: Identity, connection: ConnectionId, outbox: Outbox) -> Caller {
        Caller {
            identity,
            connection,
            outbox,
            ticket: false,
            after: Mutex::new(Vec::new()),
            cause: Mutex::new(None),
            cause_call: Mutex::new(None),
            waiting: Mutex::new(HashMap::new()),
        }
    }

    /// The same caller, marked as signed in by a window ticket.
    pub fn by_ticket(self) -> Caller {
        self.outbox.signed_in_by_ticket();
        Caller { ticket: true, ..self }
    }

    /// Whether this connection signed in by a window ticket.
    pub fn is_by_ticket(&self) -> bool {
        self.ticket
    }

    /// Runs `f` right after the current request's response is queued, so whatever `f` queues (an attach's snapshot
    /// frame) reaches the client after the response. Dropped unrun if the response could not be queued.
    pub fn after_response(&self, f: impl FnOnce() + Send + 'static) {
        self.after.lock().expect("caller lock").push(Box::new(f));
    }

    /// Runs the work left for after the response, as the server does once it is queued (tests and in-process callers
    /// that use [`Router::dispatch`]).
    #[cfg(test)]
    pub(crate) fn run_after_response(&self) {
        let pending = std::mem::take(&mut *self.after.lock().expect("caller lock"));
        for f in pending {
            f();
        }
    }

    /// Drops the work left for after the response, as the server does when it could not be queued.
    #[cfg(test)]
    pub(crate) fn drop_after_response(&self) {
        self.after.lock().expect("caller lock").clear();
    }

    /// The work left for after the current request's answer, taken out of the connection's list: it belongs to that
    /// request alone.
    fn take_after(&self) -> Afters {
        std::mem::take(&mut *self.after.lock().expect("caller lock"))
    }

    /// The pending call the request being handled acts for, if it named one.
    pub fn cause(&self) -> Option<CallFrom> {
        self.cause.lock().expect("caller lock").clone()
    }

    /// Which pending call that is.
    pub fn cause_call(&self) -> Option<CallId> {
        *self.cause_call.lock().expect("caller lock")
    }

    /// Gives up one of this connection's waiting deferred calls: it is answered `cancelled`. False when no such call
    /// waits (answered, or never deferred).
    pub fn cancel(&self, request: u32) -> bool {
        match self.waiting.lock().expect("caller lock").remove(&request) {
            Some(handle) => {
                handle.abort();
                true
            }
            None => false,
        }
    }

    /// Gives up every waiting deferred call (its plugin was turned off, say).
    pub fn cancel_all(&self) {
        for (_, handle) in self.waiting.lock().expect("caller lock").drain() {
            handle.abort();
        }
    }

    pub(crate) fn waiting(&self, request: u32, handle: AbortHandle) {
        self.waiting.lock().expect("caller lock").insert(request, handle);
    }

    /// Whether a deferred call with this request id still waits.
    pub(crate) fn is_waiting(&self, request: u32) -> bool {
        self.waiting.lock().expect("caller lock").contains_key(&request)
    }

    pub(crate) fn answered(&self, request: u32) {
        self.waiting.lock().expect("caller lock").remove(&request);
    }

    pub(crate) fn in_flight(&self) -> usize {
        self.waiting.lock().expect("caller lock").len()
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

    /// The grant's own refusal for `M`, byte for byte: a handler that refuses on a rule of its own (a missing or
    /// spent approval, the wrong connection) says nothing more than the router would.
    pub fn refused<M: Method>() -> Self {
        HandlerError(wire(ErrorCode::Refused, format!("{} requires {}", M::NAME, M::CAPABILITY.name())))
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

/// A deferred call past its checks: what runs it, given the state.
type Start<S> = Box<dyn FnOnce(Arc<S>) -> Answer + Send>;

/// A registered method's parse, check and call, answering an `R`.
type Handler<S, R> = Box<dyn Fn(&S, &Caller, Ask, Value) -> Result<R, WireError> + Send + Sync>;

enum Entry<S> {
    Now(Handler<S, Value>),
    Later(Handler<S, Start<S>>),
    Either(Handler<S, Ready<S>>),
}

/// What a method registered with [`Router::add_either`] gave once past its checks: its answer, or the start of a
/// deferred call.
enum Ready<S> {
    Now(Value),
    Later(Start<S>),
}

/// What a handler registered with [`Router::add_either`] answers: at once, or later by the future it makes from the
/// state and the call (as [`Router::add_later`]'s handler does).
pub enum Soon<R, S> {
    Now(Result<R, HandlerError>),
    #[allow(clippy::type_complexity)]
    Later(Box<dyn FnOnce(&Arc<S>, Call) -> BoxFuture<'static, Result<R, HandlerError>> + Send>),
}

pub struct Router<S> {
    entries: HashMap<&'static str, Entry<S>>,
}

/// A plugin's backend calls only the host methods and liveness; a program it started, only the commands and
/// liveness. Everything else is refused before the grant is looked up.
fn reachable(who: &Identity, method: &str) -> bool {
    match who {
        Identity::Plugin { .. } => is_plugin_method(method),
        Identity::PluginChild { .. } => is_plugin_child_method(method),
        Identity::Owner { .. } | Identity::LocalShell | Identity::Guest { .. } | Identity::Agent { .. } => true,
    }
}

fn refusal<M: Method>() -> WireError {
    wire(ErrorCode::Refused, format!("{} requires {}", M::NAME, M::CAPABILITY.name()))
}

/// Every check before a handler runs: the structural rule, the cause, the live grant narrowed to that cause, the
/// target, and the grant rule. Answers the target and the cause. No grant (an ended guest, a removed device, a
/// plugin turned off), an unknown target, a spent cause and one the caller may not touch all get the same refusal,
/// word for word: the answer must not tell a caller what exists.
fn admit<M: Method, S: Lookup>(
    state: &S,
    caller: &Caller,
    ask: Ask,
    params: &M::Params,
) -> Result<(Target, Option<CallFrom>), WireError> {
    let target = M::target(params);
    let refuse = |exists: bool| {
        // Every refused call is audited (foundations §2).
        crate::audit::refused(caller.connection, &caller.identity, M::NAME, M::CAPABILITY, &target, exists);
        Err(refusal::<M>())
    };
    if !reachable(&caller.identity, M::NAME) {
        return refuse(true);
    }
    // A `for` comes only from a plugin's link, and names a call still pending to that backend.
    let cause = match ask.cause {
        None => None,
        Some(call) => match (&caller.identity, state.cause(&caller.identity, CallId(call))) {
            (Identity::Plugin { .. }, Some(from)) => Some(from),
            _ => return refuse(true),
        },
    };
    let grant = state.grant(&caller.identity).map(|g| g.caused_by(cause.as_ref()));
    let resolved = state.resolve(&target);
    match (&grant, &resolved) {
        (Some(grant), Some(r)) if allows(grant, M::CAPABILITY, r) => {
            // A guest's act stays in the guest's project (S41), whatever else the backend's own grant reaches. Past
            // the grant check, so it tells the caller nothing about what exists.
            let there = match r {
                crate::access::Resolved::Project(p)
                | crate::access::Resolved::Terminal { project: p, .. }
                | crate::access::Resolved::Page { project: p, .. }
                | crate::access::Resolved::Room { project: p, .. }
                | crate::access::Resolved::File { project: p, .. } => Some(p),
                crate::access::Resolved::View { project, .. } => project.as_ref(),
                crate::access::Resolved::None | crate::access::Resolved::Plugin(_) => None,
            };
            if let (Some(from), Some(p)) = (cause.as_ref().filter(|f| f.is_guest()), there)
                && from.project.as_ref() != Some(p)
            {
                crate::audit::refused(caller.connection, &caller.identity, M::NAME, M::CAPABILITY, &target, true);
                return Err(
                    wire(ErrorCode::Refused, "a guest's act stays in the guest's project").because("otherProject")
                );
            }
            Ok((target, cause))
        }
        _ => refuse(resolved.is_some()),
    }
}

/// A handler's `refused` in the access log: a thing not there (`reason::NOT_FOUND`) as not found, any other as the
/// grant's refusal.
fn audit_refusal<M: Method>(e: &WireError, connection: ConnectionId, who: &Identity, target: &Target) {
    if e.code != ErrorCode::Refused {
        return;
    }
    if e.reason.as_deref() == Some(agentloft_protocol::reason::NOT_FOUND) {
        crate::audit::not_found(connection, who, M::NAME, target);
    } else {
        crate::audit::refused(connection, who, M::NAME, M::CAPABILITY, target, true);
    }
}

fn wire(code: ErrorCode, message: impl Into<String>) -> WireError {
    WireError::new(code, message)
}

impl<S> Default for Router<S> {
    fn default() -> Self {
        Router { entries: HashMap::new() }
    }
}

impl<S: Lookup + 'static> Router<S> {
    /// Registers the handler of `M`, answered at once. A second handler for the same method is a programming error.
    pub fn add<M: Method + 'static>(
        &mut self,
        handler: impl Fn(&S, &Caller, M::Params) -> Result<M::Result, HandlerError> + Send + Sync + 'static,
    ) {
        let entry = Entry::Now(Box::new(move |state, caller, ask, params| {
            // Params first: the target the grant is checked against is read out of them.
            let params: M::Params =
                serde_json::from_value(params).map_err(|e| wire(ErrorCode::BadParams, e.to_string()))?;
            let (target, cause) = admit::<M, S>(state, caller, ask, &params)?;
            *caller.cause.lock().expect("caller lock") = cause;
            *caller.cause_call.lock().expect("caller lock") = ask.cause.map(CallId);
            // A handler that refuses on a rule of its own (a late check, a missing approval, the wrong connection) is
            // audited as the grant's refusal is.
            let result = handler(state, caller, params).map_err(|e| {
                audit_refusal::<M>(&e.0, caller.connection, &caller.identity, &target);
                e.0
            });
            *caller.cause.lock().expect("caller lock") = None;
            serde_json::to_value(result?).map_err(|e| wire(ErrorCode::Failed, e.to_string()))
        }));
        let previous = self.entries.insert(M::NAME, entry);
        assert!(previous.is_none(), "two handlers for {}", M::NAME);
    }

    /// Registers the handler of `M`, answered later: the same checks as [`Router::add`], then the future runs
    /// beside the connection's other requests (pings included) until its deadline, from `limit` and the call's
    /// `timeoutMs`. A call past its deadline is answered `timeout`, a cancelled one `cancelled`; a closed
    /// connection drops it.
    pub fn add_later<M: Method + 'static>(
        &mut self,
        limit: Limit,
        handler: impl Fn(&Arc<S>, Call, M::Params) -> BoxFuture<'static, Result<M::Result, HandlerError>>
        + Send
        + Sync
        + 'static,
    ) where
        S: Send + Sync,
        M::Params: Send,
    {
        let handler = Arc::new(handler);
        let entry = Entry::Later(Box::new(move |state, caller, ask, params| {
            let params: M::Params =
                serde_json::from_value(params).map_err(|e| wire(ErrorCode::BadParams, e.to_string()))?;
            let (target, cause) = admit::<M, S>(state, caller, ask, &params)?;
            let deadline = Instant::now() + limit.of(ask)?;
            let after = Arc::new(Mutex::new(Vec::new()));
            let call = Call {
                identity: caller.identity.clone(),
                connection: caller.connection,
                outbox: caller.outbox.clone(),
                cause,
                cause_call: ask.cause.map(CallId),
                deadline,
                after: after.clone(),
                by_ticket: caller.is_by_ticket(),
            };
            let (who, connection) = (caller.identity.clone(), caller.connection);
            let handler = handler.clone();
            Ok(Box::new(move |state: Arc<S>| {
                let future = handler(&state, call, params);
                Answer::Later {
                    deadline,
                    future: Box::pin(async move {
                        let result = future.await.map_err(|e| {
                            audit_refusal::<M>(&e.0, connection, &who, &target);
                            e.0
                        });
                        let result = result
                            .and_then(|r| serde_json::to_value(r).map_err(|e| wire(ErrorCode::Failed, e.to_string())));
                        let after = std::mem::take(&mut *after.lock().expect("call lock"));
                        (result, after)
                    }),
                }
            }) as Start<S>)
        }));
        let previous = self.entries.insert(M::NAME, entry);
        assert!(previous.is_none(), "two handlers for {}", M::NAME);
    }

    /// Registers the handler of `M`, which answers each call at once or later, as it says
    /// ([`Soon`]): the same checks as [`Router::add`], then an at-once answer is answered as [`Router::add`]'s and a
    /// later one runs as [`Router::add_later`]'s, within `limit`. For a method whose calls mostly answer at once and
    /// some must wait (an agent's open waits for its adapter); [`Router::dispatch`] answers the at-once ones.
    pub fn add_either<M: Method + 'static>(
        &mut self,
        limit: Limit,
        handler: impl Fn(&S, &Caller, M::Params) -> Soon<M::Result, S> + Send + Sync + 'static,
    ) where
        S: Send + Sync,
        M::Result: Send,
    {
        let entry = Entry::Either(Box::new(move |state, caller, ask, params| {
            let params: M::Params =
                serde_json::from_value(params).map_err(|e| wire(ErrorCode::BadParams, e.to_string()))?;
            let (target, cause) = admit::<M, S>(state, caller, ask, &params)?;
            *caller.cause.lock().expect("caller lock") = cause.clone();
            let soon = handler(state, caller, params);
            *caller.cause.lock().expect("caller lock") = None;
            let (who, connection) = (caller.identity.clone(), caller.connection);
            let make = match soon {
                Soon::Now(result) => {
                    let result = result.map_err(|e| {
                        audit_refusal::<M>(&e.0, connection, &who, &target);
                        e.0
                    })?;
                    return Ok(Ready::Now(
                        serde_json::to_value(result).map_err(|e| wire(ErrorCode::Failed, e.to_string()))?,
                    ));
                }
                Soon::Later(make) => make,
            };
            let deadline = Instant::now() + limit.of(ask)?;
            let after = Arc::new(Mutex::new(Vec::new()));
            let call = Call {
                identity: caller.identity.clone(),
                connection,
                outbox: caller.outbox.clone(),
                cause,
                cause_call: ask.cause.map(CallId),
                deadline,
                after: after.clone(),
                by_ticket: caller.is_by_ticket(),
            };
            Ok(Ready::Later(Box::new(move |state: Arc<S>| {
                let future = make(&state, call);
                Answer::Later {
                    deadline,
                    future: Box::pin(async move {
                        let result = future.await.map_err(|e| {
                            audit_refusal::<M>(&e.0, connection, &who, &target);
                            e.0
                        });
                        let result = result
                            .and_then(|r| serde_json::to_value(r).map_err(|e| wire(ErrorCode::Failed, e.to_string())));
                        let after = std::mem::take(&mut *after.lock().expect("call lock"));
                        (result, after)
                    }),
                }
            }) as Start<S>))
        }));
        let previous = self.entries.insert(M::NAME, entry);
        assert!(previous.is_none(), "two handlers for {}", M::NAME);
    }

    /// The protocol methods that have no handler. The daemon refuses to start unless this is empty, so a
    /// method added to the protocol cannot ship unanswered.
    pub fn missing(&self) -> Vec<&'static str> {
        all_methods().into_iter().map(|m| m.name).filter(|n| !self.entries.contains_key(n)).collect()
    }

    /// Answers a request as the server does: now, or later. The work the handler left for after its answer comes
    /// with it, so a request's after-work never runs on another request's answer.
    pub fn handle(&self, state: &Arc<S>, caller: &Caller, method: &str, params: Value, ask: Ask) -> Dispatched {
        let answer = match self.entries.get(method) {
            Some(Entry::Now(entry)) => Answer::Now(entry(state, caller, ask, params)),
            Some(Entry::Later(entry)) => match entry(state, caller, ask, params) {
                Ok(start) => start(state.clone()),
                Err(e) => Answer::Now(Err(e)),
            },
            Some(Entry::Either(entry)) => match entry(state, caller, ask, params) {
                Ok(Ready::Now(answer)) => Answer::Now(Ok(answer)),
                Ok(Ready::Later(start)) => start(state.clone()),
                Err(e) => Answer::Now(Err(e)),
            },
            None => Answer::Now(Err(wire(ErrorCode::UnknownMethod, format!("no method {method}")))),
        };
        Dispatched { answer, after: caller.take_after() }
    }

    /// A request answered at once, its after-work left on the caller (`Caller::run_after_response`), as tests and
    /// in-process callers use it. A deferred method gets past its checks and is then answered `failed`: it needs
    /// [`Router::handle`].
    pub fn dispatch(&self, state: &S, caller: &Caller, method: &str, params: Value) -> Result<Value, WireError> {
        match self.entries.get(method) {
            Some(Entry::Now(entry)) => entry(state, caller, Ask::default(), params),
            Some(Entry::Later(entry)) => entry(state, caller, Ask::default(), params)
                .and_then(|_| Err(wire(ErrorCode::Failed, format!("{method} answers later: use Router::handle")))),
            Some(Entry::Either(entry)) => match entry(state, caller, Ask::default(), params)? {
                Ready::Now(answer) => Ok(answer),
                Ready::Later(_) => Err(wire(ErrorCode::Failed, format!("{method} answers later: use Router::handle"))),
            },
            None => Err(wire(ErrorCode::UnknownMethod, format!("no method {method}"))),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::outbox::Limits;
    use crate::state::{State, fake_state, guest, owner};

    /// A method that takes longer gets its time by default, and a call may still ask for up to the 60 s every
    /// deferred method allows (or the method's own, when longer).
    #[test]
    fn a_longer_methods_time_is_its_default_not_a_cap_under_60_s() {
        let ask = |ms| Ask { cause: None, timeout_ms: ms };
        let fetch = Limit::taking(30);
        assert_eq!(fetch.of(ask(None)).unwrap(), Duration::from_secs(30));
        assert_eq!(fetch.of(ask(Some(45_000))).unwrap(), Duration::from_secs(45), "up to 60 s");
        assert!(fetch.of(ask(Some(60_001))).is_err());
        let sign_in = Limit::taking(300);
        assert_eq!(sign_in.of(ask(Some(300_000))).unwrap(), Duration::from_secs(300));
        assert!(sign_in.of(ask(Some(300_001))).is_err());
    }
    use crate::terminal::fake::FakeScript;
    use agentloft_protocol::{
        ChildId, DeviceId, Empty, GuestId, Launch, Ping, PingResult, PluginId, ProjectId, ProjectInfo, ProjectUpdate,
        ServerMessage, TerminalAttach, TerminalAttachResult, TerminalClose, TerminalId, TerminalInput, TerminalOpen,
        TerminalOpenResult,
    };
    use serde_json::json;
    use std::sync::Arc;

    fn router() -> Router<State> {
        let mut r = Router::default();
        r.add::<Ping>(|_, _, _| Ok(PingResult { protocol: 1 }));
        r.add::<ProjectUpdate>(|_, _, p| {
            Ok(ProjectInfo {
                id: p.project,
                name: p.name.unwrap_or_default(),
                color: agentloft_protocol::ProjectColor::Blue,
                open: true,
                folder: None,
                ask_before_close: None,
            })
        });
        r.add::<TerminalOpen>(|_, _, _| Ok(TerminalOpenResult { terminal: TerminalId(1) }));
        r.add::<TerminalClose>(|_, _, _| Ok(Empty {}));
        r.add::<TerminalAttach>(|_, _, _| Ok(TerminalAttachResult { cols: 80, rows: 24, chunk: 0, owner: None }));
        r.add::<TerminalInput>(|_, _, _| Ok(Empty {}));
        r
    }

    /// Projects p1 and p2 (guest g1 of p1, g2 of p2), terminal 1 in p1 and terminal 2 in p2 (fake programs).
    fn state() -> Arc<State> {
        let (s, _) = fake_state(&["p1", "p2"], FakeScript::default());
        for p in ["p1", "p2"] {
            s.open(&ProjectId(p.into()), Launch::Shell, None, &owner(), 80, 24).unwrap();
        }
        s
    }

    fn caller(state: &Arc<State>, who: Identity) -> Caller {
        let outbox = Outbox::new(who.clone(), state.clone(), Limits::default());
        Caller::new(who, ConnectionId(1), outbox)
    }

    /// The error a client would read, as bytes on the wire.
    fn on_the_wire(error: WireError) -> String {
        serde_json::to_string(&ServerMessage::Error { id: Some(1), error }).unwrap()
    }

    /// Params that parse for every method, on project p1 and terminal 1.
    fn sample(method: &str) -> Value {
        match method {
            "system.ping"
            | "system.fonts"
            | "state.sync"
            | "network.get"
            | "network.reset"
            | "network.test"
            | "access.pairLink"
            | "agents.list"
            | "daemon.stop"
            | "secrets.unlock"
            | "access.windowTicket" => json!({}),
            "browser.open" => json!({"project": "p1", "address": ""}),
            "browser.list" | "folders.allowed" => json!({"project": "p1"}),
            "browser.go" => json!({"page": 1, "address": ""}),
            "browser.load" | "browser.reload" | "browser.close" => json!({"page": 1}),
            "browser.place" => json!({"page": 1, "place": "tab"}),
            "browser.report" => json!({"page": 1, "loads": 1}),
            "folders.allow" | "folders.forget" => json!({"project": "p1", "folder": "/usr/share"}),
            "files.open" => json!({"project": "p1", "path": "a"}),
            "files.read" | "files.view" | "files.openers" | "files.keep" | "files.close" => {
                json!({"file": 1, "generation": 1})
            }
            "files.openWith" => json!({"file": 1, "generation": 1, "opener": {"kind": "card"}, "place": "tab"}),
            "files.types" => json!({}),
            "files.setType" => json!({"kind": ".sh"}),
            "files.locate" | "files.download" => json!({"project": "p1", "path": "a"}),
            "files.cancelDownload" => json!({"download": 1}),
            "files.upload" => json!({"project": "p1", "folder": "", "files": []}),
            "files.uploadFile" => json!({"upload": 1, "file": 0}),
            "files.endUpload" => json!({"upload": 1}),
            "files.copy" => json!({"project": "p1", "folder": "", "paths": []}),
            "files.startCopy" => json!({"upload": 1, "skip": [], "replace": []}),
            "trash.answer" => json!({"ask": 1, "trash": true}),
            "files.save" => json!({"file": 1, "generation": 1, "revision": "x"}),
            "files.beside" => json!({"file": 1, "generation": 1, "paths": ["a"]}),
            "files.picture" | "files.follow" => json!({"file": 1, "generation": 1, "path": "a"}),
            "files.make" => json!({"file": 1, "generation": 1, "path": "a", "makes": "a"}),
            "files.addPicture" => json!({"file": 1, "generation": 1, "name": "a.png", "size": 8}),
            "files.place" => json!({"file": 1, "generation": 1, "place": "tab"}),
            "room.messages" | "room.docs" | "room.pause" | "room.resume" | "room.end" | "room.delete" | "room.show"
            | "room.hide" => json!({"room": 1}),
            "room.doc" => json!({"room": 1, "path": "shared/a"}),
            "room.deliver" | "room.remove" => json!({"room": 1, "terminal": 1}),
            "room.auto" => json!({"room": 1, "terminal": 1, "on": true}),
            "room.status" | "room.leave" | "room.read" | "room.myDocs" => json!({}),
            "room.join" => json!({"invite": "x"}),
            "room.send" => json!({"to": "all", "text": "x"}),
            "room.confirm" => json!({"room": 1, "seqs": [1]}),
            "room.get" => json!({"path": "shared/a"}),
            "room.put" => json!({"path": "shared/a", "text": "x"}),
            "network.check" | "network.set" => {
                json!({"settings": {"listen": "127.0.0.1", "port": 7433, "allow": "", "publicUrl": ""}})
            }
            "secrets.migrate" => json!({"to": "keyfile"}),
            "access.approve" => json!({"what": {"kind": "pair"}}),
            "terminal.openEntry" => json!({"project": "p1", "entry": "shell", "cols": 80, "rows": 24}),
            "layout.move" => {
                json!({"project": "p1", "item": {"kind": "terminal", "terminal": 1}, "to": {"kind": "tab"}})
            }
            "layout.rename" => json!({"project": "p1", "node": "n1", "name": "x"}),
            "layout.dissolve" => json!({"project": "p1", "node": "n1"}),
            "overlay.open" => json!({"project": "p1", "launch": {"kind": "shell"}}),
            "overlay.close" => json!({"terminal": 1}),
            "frame.set" => json!({"terminal": 1, "title": "x"}),
            "frame.press" => json!({"terminal": 1, "button": "b"}),
            "project.add" => json!({"folder": "/"}),
            "folders.list" => json!({"path": "/"}),
            "project.update" => json!({"project": "p1", "name": "x"}),
            "project.remove" => json!({"project": "p1"}),
            "terminal.open" => json!({"project": "p1", "launch": {"kind": "shell"}, "cols": 80, "rows": 24}),
            "agents.check" | "agents.notNow" | "plugin.bundled" => json!({}),
            "agents.install" => json!({"project": "p1", "agents": ["claude"], "cols": 80, "rows": 24}),
            "plugin.picture" => json!({"plugin": "p", "kind": "card"}),
            "agents.sendText" => json!({"placement": 1}),
            "agents.itemText" => json!({"placement": 1}),
            "agents.send" => json!({"terminal": 1, "text": "x"}),
            "agents.cancel" => json!({"send": "s1"}),
            "agents.clear" | "agents.queue" => json!({"terminal": 1}),
            "agent.hook" => json!({"event": "Stop"}),
            "terminal.paths" => json!({"terminal": 1, "paths": ["a"]}),
            "terminal.close" | "terminal.foreground" | "terminal.restart" | "terminal.detach" | "terminal.fit" => {
                json!({"terminal": 1})
            }
            "terminal.rename" => json!({"terminal": 1, "title": "x"}),
            "terminal.attach" | "terminal.viewport" => json!({"terminal": 1, "cols": 80, "rows": 24}),
            "terminal.input" => json!({"terminal": 1, "data": "x"}),
            "terminal.drop" => json!({"terminal": 1, "files": []}),
            "terminal.typeDrop" => json!({"terminal": 1, "upload": 1}),
            "client.appearance" => json!({"termFg": "#000000", "termBg": "#ffffff", "cursor": "#000000"}),
            "settings.set" => json!({"key": "switchToOpened", "value": false}),
            "access.invite" => json!({"project": "p1", "name": "x", "scope": "all", "tabs": [], "expires": "hour"}),
            "access.revokeInvite" => json!({"invite": "i1"}),
            "access.removeGuest" => json!({"guest": "g1"}),
            "access.deviceSeen" => json!({"device": "d1"}),
            "access.removeDevice" => json!({"device": "d1"}),
            other => agentloft_protocol::plugin::examples::example_params(other)
                .unwrap_or_else(|| panic!("no sample params for {other}: add them here")),
        }
    }

    /// An identity whose record is missing or ended is nobody: refused on every method, liveness included, before
    /// any handler runs.
    #[tokio::test]
    async fn an_identity_with_no_grant_is_refused_everywhere() {
        let s = state();
        let r = crate::router();
        let nobody = [
            Identity::Guest { id: GuestId("g-ended".into()) },
            Identity::Owner { device: DeviceId("d-removed".into()) },
            Identity::Agent { terminal: TerminalId(99) },
            Identity::Plugin { id: PluginId("uninstalled".into()), project: None },
            Identity::PluginChild { id: PluginId("uninstalled".into()), project: None, child: ChildId(1) },
        ];
        for who in nobody {
            let c = caller(&s, who.clone());
            for m in agentloft_protocol::all_methods() {
                let err = r.dispatch(&s, &c, m.name, sample(m.name)).unwrap_err();
                assert_eq!(err.code, ErrorCode::Refused, "{who:?} {}", m.name);
            }
        }
        // The same params pass for the owner, so the refusals above were the grant's.
        let c = caller(&s, owner());
        assert!(r.dispatch(&s, &c, "system.ping", sample("system.ping")).is_ok());
        assert!(r.dispatch(&s, &c, "state.sync", sample("state.sync")).is_ok());
    }

    #[tokio::test]
    async fn a_complete_router_misses_nothing() {
        assert!(crate::router().missing().is_empty());
        let mut partial: Router<State> = Router::default();
        partial.add::<Ping>(|_, _, _| Ok(PingResult { protocol: 1 }));
        assert!(partial.missing().contains(&"project.update"));
        assert!(!partial.missing().contains(&"system.ping"));
    }

    #[tokio::test]
    async fn refused_before_the_handler_runs() {
        let s = state();
        let mut r: Router<State> = Router::default();
        r.add::<ProjectUpdate>(|_, _, _| panic!("the handler ran for a refused caller"));
        r.add::<TerminalInput>(|_, _, _| panic!("the handler ran for a refused caller"));
        let c = caller(&s, guest(1));
        let err = r.dispatch(&s, &c, "project.update", json!({"project": "p1", "name": "x"})).unwrap_err();
        assert_eq!(err.code, ErrorCode::Refused);
        let err = r.dispatch(&s, &c, "terminal.input", json!({"terminal": 1, "data": "x"})).unwrap_err();
        assert_eq!(err.code, ErrorCode::Refused, "a guest's input");
    }

    /// Listing folders reads the owner's disk: a guest, an agent, a plugin's backend and a program it started are
    /// refused before the handler runs, so before any folder is read.
    #[tokio::test]
    async fn listing_folders_is_refused_before_any_read() {
        let (s, _) = plugin_world();
        let mut r: Router<State> = Router::default();
        r.add_later::<agentloft_protocol::FoldersList>(Limit::DEFAULT, |_, _, _| {
            panic!("the handler ran for a refused caller")
        });
        let refused = [
            guest(1),
            Identity::Agent { terminal: TerminalId(1) },
            app("a"),
            Identity::PluginChild { id: PluginId("a".into()), project: None, child: ChildId(1) },
        ];
        for who in refused {
            let c = caller(&s, who.clone());
            // Each is somebody here (liveness passes), so the refusal below is the folders rule's.
            assert!(not_refused(&crate::router(), &s, &c, "system.ping", json!({})), "{who:?} is nobody");
            let err = r.dispatch(&s, &c, "folders.list", json!({"path": "/"})).unwrap_err();
            assert_eq!(err.code, ErrorCode::Refused, "{who:?}");
        }
        // Every owner reaches it, and the daemon's handler answers from the disk.
        let r = crate::router();
        let tmp = tempfile::tempdir().unwrap();
        std::fs::create_dir(tmp.path().join("inside")).unwrap();
        let path = format!("{}/", tmp.path().display());
        for who in [owner(), Identity::LocalShell] {
            let c = caller(&s, who.clone());
            let answer = match r.handle(&s, &c, "folders.list", json!({"path": path}), Ask::default()).answer {
                Answer::Now(answer) => answer,
                Answer::Later { future, .. } => future.await.0,
            };
            assert_eq!(answer.unwrap(), json!({"folders": [format!("{path}inside")], "more": false}), "{who:?}");
        }
    }

    #[tokio::test]
    async fn bad_params_and_unknown_methods_are_answered() {
        let s = state();
        let c = caller(&s, owner());
        let err = router().dispatch(&s, &c, "project.update", json!({"name": 3})).unwrap_err();
        assert_eq!(err.code, ErrorCode::BadParams);
        let err = router().dispatch(&s, &c, "project.delete", json!({})).unwrap_err();
        assert_eq!(err.code, ErrorCode::UnknownMethod);
    }

    #[tokio::test]
    async fn the_owner_is_served() {
        let s = state();
        let c = caller(&s, owner());
        let out = router().dispatch(&s, &c, "project.update", json!({"project": "p1", "name": "x"}));
        assert_eq!(out.unwrap()["name"], "x");
        let out = router().dispatch(&s, &c, "terminal.attach", json!({"terminal": 2, "cols": 80, "rows": 24}));
        assert_eq!(out.unwrap(), json!({"cols": 80, "rows": 24, "chunk": 0, "owner": null}));
    }

    #[tokio::test]
    async fn an_unknown_project_is_refused_even_for_the_owner() {
        let s = state();
        let c = caller(&s, owner());
        let err = router().dispatch(&s, &c, "project.update", json!({"project": "nope", "name": "x"})).unwrap_err();
        assert_eq!(err.code, ErrorCode::Refused);
        let open = json!({"project": "nope", "launch": {"kind": "shell"}, "cols": 80, "rows": 24});
        assert_eq!(router().dispatch(&s, &c, "terminal.open", open).unwrap_err().code, ErrorCode::Refused);
    }

    /// A guest learns nothing from the difference between a terminal that does not exist and one of another
    /// project: the error is the same, byte for byte, for every terminal method.
    #[tokio::test]
    async fn an_unknown_terminal_and_a_foreign_one_answer_identically() {
        let s = state();
        let r = router();
        let c = caller(&s, guest(1));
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
            assert_eq!(foreign.code, ErrorCode::Refused, "{method}");
            assert_eq!(on_the_wire(foreign), on_the_wire(unknown), "{method}");
        }
    }

    /// A layout change names several terminals and nodes: one of them in another project, or unknown, refuses the
    /// whole call before any handler runs, with the same bytes as an unknown one, even for the owner.
    #[tokio::test]
    async fn a_layout_target_with_one_foreign_id_is_refused_as_unknown() {
        let s = state();
        let c = caller(&s, owner());
        let r = crate::router();
        let moving = |to: Value| json!({"project": "p1", "item": {"kind": "terminal", "terminal": 1}, "to": to});
        let foreign = r.dispatch(&s, &c, "layout.move", moving(json!({"kind": "beside", "pane": 2, "side": "right"})));
        let unknown = r.dispatch(&s, &c, "layout.move", moving(json!({"kind": "beside", "pane": 99, "side": "right"})));
        let (foreign, unknown) = (foreign.unwrap_err(), unknown.unwrap_err());
        assert_eq!(foreign.code, ErrorCode::Refused);
        assert_eq!(on_the_wire(foreign), on_the_wire(unknown));
        let before = moving(json!({"kind": "tab", "before": {"kind": "terminal", "terminal": 2}}));
        assert_eq!(r.dispatch(&s, &c, "layout.move", before).unwrap_err().code, ErrorCode::Refused, "a foreign anchor");
        let node = json!({"project": "p1", "node": "nope"});
        assert_eq!(
            r.dispatch(&s, &c, "layout.dissolve", node).unwrap_err().code,
            ErrorCode::Refused,
            "an unknown node"
        );
        // Every id in the project: the grant passes and the handler answers.
        let own = r.dispatch(&s, &c, "layout.move", moving(json!({"kind": "tab"}))).expect("past the grant check");
        assert!(own["rev"].is_number(), "{own}");
    }

    /// A desktop window's ticket and an approval come only from the local socket without a token: this Mac's token
    /// over TCP, a window signed in by a ticket, a guest and an agent are refused, with the grant's own bytes.
    #[tokio::test]
    async fn only_the_local_shell_mints_tickets_and_approvals() {
        let s = state();
        let r = crate::router();
        let guest = caller(&s, guest(1));
        for method in ["access.windowTicket", "access.approve"] {
            let grant = on_the_wire(r.dispatch(&s, &guest, method, sample(method)).unwrap_err());
            let others = [
                caller(&s, owner()),
                caller(&s, owner()).by_ticket(),
                caller(&s, Identity::Agent { terminal: TerminalId(1) }),
            ];
            for c in others {
                let err = r.dispatch(&s, &c, method, sample(method)).unwrap_err();
                assert_eq!(on_the_wire(err), grant, "{:?} {method}", c.identity);
            }
            let shell = caller(&s, Identity::LocalShell);
            assert!(r.dispatch(&s, &shell, method, sample(method)).is_ok(), "{method} from the local shell");
        }
    }

    /// From a window signed in by a ticket, `pairLink` and `invite` spend an approval for exactly that: none, a used
    /// one, one for the other call or for another project are refused as the grant refuses, and a refused one is used
    /// up too. Any other connection's `approval` is ignored.
    #[tokio::test]
    async fn a_window_widens_only_with_its_own_approval() {
        let s = state();
        let r = crate::router();
        let shell = caller(&s, Identity::LocalShell);
        let window = caller(&s, owner()).by_ticket();
        let approve = |what: Value| {
            let answer = r.dispatch(&s, &shell, "access.approve", json!({"what": what})).unwrap();
            answer["approval"].as_str().unwrap().to_string()
        };
        let pair = |approval: Option<&str>| json!({"approval": approval});
        let invite = |project: &str, approval: &str| json!({"project": project, "name": "x", "scope": "all", "tabs": [], "expires": "hour", "approval": approval});
        let refusal = on_the_wire(r.dispatch(&s, &caller(&s, guest(1)), "access.pairLink", pair(None)).unwrap_err());
        let refused = |method: &str, params: Value| {
            let err = r.dispatch(&s, &window, method, params).unwrap_err();
            assert_eq!(err.code, ErrorCode::Refused, "{method}");
            err
        };

        assert_eq!(on_the_wire(refused("access.pairLink", pair(None))), refusal, "no approval");
        let for_p1 = approve(json!({"kind": "invite", "project": "p1", "scope": "all", "tabs": [], "expires": "hour"}));
        refused("access.pairLink", pair(Some(&for_p1)));
        refused("access.invite", invite("p1", &for_p1));
        let paired = approve(json!({"kind": "pair"}));
        assert!(r.dispatch(&s, &window, "access.pairLink", pair(Some(&paired))).is_ok(), "its own approval");
        refused("access.pairLink", pair(Some(&paired)));
        let for_p2 = approve(json!({"kind": "invite", "project": "p2", "scope": "all", "tabs": [], "expires": "hour"}));
        refused("access.invite", invite("p1", &for_p2));
        let for_p1 = approve(json!({"kind": "invite", "project": "p1", "scope": "all", "tabs": [], "expires": "hour"}));
        assert!(r.dispatch(&s, &window, "access.invite", invite("p1", &for_p1)).is_ok(), "an invite to its project");

        // A plugin install's approval widens nothing else.
        let install = approve(json!({"kind": "install", "stage": "s1", "manifestHash": "h"}));
        refused("access.pairLink", pair(Some(&install)));
        refused("access.invite", invite("p1", &install));

        let plain = caller(&s, owner());
        assert!(r.dispatch(&s, &plain, "access.pairLink", pair(Some("made-up"))).is_ok(), "ignored elsewhere");
    }

    /// Every method that widens access or invites, present and future: a window signed in by a ticket that sends no
    /// approval is refused. A new such method whose handler forgets the approval fails here.
    #[tokio::test]
    async fn every_widening_method_needs_an_approval_from_a_window() {
        let s = state();
        let r = crate::router();
        let window = caller(&s, owner()).by_ticket();
        let widening: Vec<&str> = agentloft_protocol::all_methods()
            .into_iter()
            .filter(|m| {
                matches!(
                    m.capability,
                    agentloft_protocol::Capability::AccessWiden | agentloft_protocol::Capability::AccessInvite
                )
            })
            .map(|m| m.name)
            // A plugin's grant and guests' sight widen with an approval of their own.
            .chain(["plugin.approve", "plugin.settings.grant", "plugin.visibility", "folders.allow"])
            .collect();
        assert!(widening.contains(&"access.pairLink") && widening.contains(&"access.invite"), "{widening:?}");
        for method in widening {
            // Deferred methods (an update stops the old version first) answer through `handle`.
            let err = match r.handle(&s, &window, method, sample(method), Ask::default()).answer {
                Answer::Now(answer) => answer.unwrap_err(),
                Answer::Later { future, .. } => future.await.0.unwrap_err(),
            };
            assert_eq!(err.code, ErrorCode::Refused, "{method}");
        }
    }

    /// An invite with bad params keeps the window's approval for the good call after it; an invite approved for a
    /// project that does not exist is refused at once.
    #[tokio::test]
    async fn approvals_are_spent_only_by_a_good_call_for_a_real_project() {
        let s = state();
        let r = crate::router();
        let shell = caller(&s, Identity::LocalShell);
        let window = caller(&s, owner()).by_ticket();
        let unknown =
            json!({"what": {"kind": "invite", "project": "nope", "scope": "all", "tabs": [], "expires": "hour"}});
        assert_eq!(r.dispatch(&s, &shell, "access.approve", unknown).unwrap_err().code, ErrorCode::Refused);
        let approval = r.dispatch(
            &s,
            &shell,
            "access.approve",
            json!({"what": {"kind": "invite", "project": "p1", "scope": "all", "tabs": [], "expires": "hour"}}),
        );
        let approval = approval.unwrap()["approval"].as_str().unwrap().to_string();
        let invite = |name: &str| json!({"project": "p1", "name": name, "scope": "all", "tabs": [], "expires": "hour", "approval": approval});
        let bad = r.dispatch(&s, &window, "access.invite", invite("  ")).unwrap_err();
        assert_eq!(bad.code, ErrorCode::BadParams);
        assert!(r.dispatch(&s, &window, "access.invite", invite("Dana")).is_ok(), "the approval was kept");
    }

    /// An invite approval is for the project, scope, tabs and expiry the dialog showed, compared whole: one tab for an
    /// hour does not invite to every tab, another tab or for a week. The tabs' order and repeats change nothing.
    /// `access.approve` refuses a tab of another project or none at all, and the scopes `access.invite` refuses.
    #[tokio::test]
    async fn an_invite_approval_covers_exactly_what_was_shown() {
        let s = state();
        let r = crate::router();
        let p1 = ProjectId("p1".into());
        let third = s.open(&p1, Launch::Shell, None, &owner(), 80, 24).unwrap().0;
        let shell = caller(&s, Identity::LocalShell);
        let window = caller(&s, owner()).by_ticket();
        let what = |scope: &str, tabs: Value, expires: &str| json!({"what": {"kind": "invite", "project": "p1", "scope": scope, "tabs": tabs, "expires": expires}});
        let approve = |params: Value| r.dispatch(&s, &shell, "access.approve", params);
        let invite = |scope: &str, tabs: Value, expires: &str, approval: &str| {
            let params = json!({"project": "p1", "name": "Dana", "scope": scope, "tabs": tabs, "expires": expires, "approval": approval});
            r.dispatch(&s, &window, "access.invite", params)
        };
        let one_tab_an_hour =
            || approve(what("only", json!([1]), "hour")).unwrap()["approval"].as_str().unwrap().to_string();
        for (scope, tabs, expires) in [
            ("all", json!([]), "hour"),
            ("only", json!([third]), "hour"),
            ("only", json!([1, third]), "hour"),
            ("only", json!([1]), "week"),
        ] {
            let err = invite(scope, tabs.clone(), expires, &one_tab_an_hour()).unwrap_err();
            assert_eq!(err.code, ErrorCode::Refused, "{scope} {tabs} {expires}");
        }
        assert!(invite("only", json!([1, 1]), "hour", &one_tab_an_hour()).is_ok(), "the same tab, given twice");
        let two = approve(what("only", json!([third, 1]), "day")).unwrap()["approval"].as_str().unwrap().to_string();
        assert!(invite("only", json!([1, third]), "day", &two).is_ok(), "in another order");

        assert_eq!(approve(what("only", json!([2]), "hour")).unwrap_err().code, ErrorCode::Refused, "p2's tab");
        assert_eq!(approve(what("only", json!([1, 99]), "hour")).unwrap_err().code, ErrorCode::Refused, "no such tab");
        assert_eq!(approve(what("all", json!([1]), "hour")).unwrap_err().code, ErrorCode::BadParams);
        assert_eq!(approve(what("only", json!([]), "hour")).unwrap_err().code, ErrorCode::BadParams);
        let old = json!({"what": {"kind": "invite", "project": "p1"}});
        assert_eq!(approve(old).unwrap_err().code, ErrorCode::BadParams, "the old shape");
    }

    #[tokio::test]
    async fn an_unknown_terminal_is_refused_even_for_the_owner() {
        let s = state();
        let c = caller(&s, owner());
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
        let c = caller(&s, guest(1));
        let open = |p: &str| json!({"project": p, "launch": {"kind": "shell"}, "cols": 80, "rows": 24});
        let foreign = r.dispatch(&s, &c, "terminal.open", open("p2")).unwrap_err();
        let unknown = r.dispatch(&s, &c, "terminal.open", open("nope")).unwrap_err();
        assert_eq!(on_the_wire(foreign), on_the_wire(unknown), "open");
        let update = |p: &str| json!({"project": p, "name": "x"});
        let foreign = r.dispatch(&s, &c, "project.update", update("p2")).unwrap_err();
        let unknown = r.dispatch(&s, &c, "project.update", update("nope")).unwrap_err();
        assert_eq!(on_the_wire(foreign), on_the_wire(unknown), "update");
    }

    #[tokio::test]
    async fn a_handler_may_answer_any_wire_error() {
        let s = state();
        let mut r: Router<State> = Router::default();
        r.add::<TerminalInput>(|_, _, _| Err(HandlerError::bad_params("data is over 64 KiB")));
        r.add::<TerminalClose>(|_, _, _| Err("no such thing".into()));
        let c = caller(&s, owner());
        let err = r.dispatch(&s, &c, "terminal.input", json!({"terminal": 1, "data": "x"})).unwrap_err();
        assert_eq!(err.code, ErrorCode::BadParams);
        let err = r.dispatch(&s, &c, "terminal.close", json!({"terminal": 1})).unwrap_err();
        assert_eq!((err.code, err.message.as_str()), (ErrorCode::Failed, "no such thing"));
    }

    #[tokio::test]
    async fn after_response_runs_once_and_drops_on_failure() {
        let s = state();
        let c = caller(&s, owner());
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

    /// Another protocol version is `protocolMismatch`, never `unauthenticated`: a client forgets its credential only
    /// when the credential named no one.
    #[tokio::test]
    async fn protocol_mismatch_is_not_unauthenticated() {
        use futures_util::{SinkExt, StreamExt};
        use tokio_tungstenite::tungstenite::Message;
        let s = state();
        let tokens = std::collections::HashMap::from([("owner".to_string(), owner()), ("guest".to_string(), guest(1))]);
        let open = Arc::new(crate::server::Open::default());
        let daemon = Arc::new(crate::server::Daemon::new(crate::router(), s, tokens, Limits::default(), open));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(crate::server::serve(listener, daemon));
        let first = |token: &'static str, protocol: u32| async move {
            let (mut ws, _) = tokio_tungstenite::connect_async(format!("ws://{addr}")).await.unwrap();
            let hello = json!({"type": "hello", "token": token, "protocol": protocol}).to_string();
            ws.send(Message::text(hello)).await.unwrap();
            let msg =
                tokio::time::timeout(std::time::Duration::from_secs(5), ws.next()).await.unwrap().unwrap().unwrap();
            let v: Value = serde_json::from_str(msg.to_text().unwrap()).unwrap();
            v
        };
        let v = agentloft_protocol::PROTOCOL_VERSION;
        assert_eq!(first("owner", v + 1).await["error"]["code"], "protocolMismatch", "a good token, another version");
        assert_eq!(first("nobody", v + 1).await["error"]["code"], "protocolMismatch", "the version is checked first");
        assert_eq!(first("nobody", v).await["error"]["code"], "unauthenticated");
        assert_eq!(first("owner", v).await["type"], "welcome");
        // Every welcome names the client build, a guest's too.
        for token in ["owner", "guest"] {
            let welcome = first(token, v).await;
            assert_eq!(welcome["client"], crate::http::client_build(), "{token}");
        }
    }

    use crate::plugins::ports::PluginRecords as _;
    use crate::plugins::record::test_record;
    use agentloft_protocol::PluginScope;

    // ---- plugins ------------------------------------------------------------------------------------------------

    /// Projects p1 and p2, terminal 1 in p1; plugin `a` on in p1 with every right, plugin `b` on in p2.
    fn plugin_world() -> (Arc<State>, Arc<crate::ports::fake::MemModel>) {
        let (s, mem, _) = plugin_world_with_hosts();
        (s, mem)
    }

    /// [`plugin_world`], with backends whose pending calls a test sets.
    fn plugin_world_with_hosts()
    -> (Arc<State>, Arc<crate::ports::fake::MemModel>, Arc<crate::plugins::fake::RecordingHosts>) {
        let hosts = Arc::new(crate::plugins::fake::RecordingHosts::default());
        let rights = crate::access::Rights {
            protocol: [
                agentloft_protocol::ProtocolRight::Notify,
                agentloft_protocol::ProtocolRight::TerminalsOpen,
                agentloft_protocol::ProtocolRight::TerminalsRead,
                agentloft_protocol::ProtocolRight::LinksOpen,
                agentloft_protocol::ProtocolRight::FilesOpen,
                agentloft_protocol::ProtocolRight::TransfersOffer,
            ]
            .into(),
            run: true,
            files_read: true,
            files_write: true,
            net_public: true,
            net_server: true,
            oauth: true,
        };
        let records = vec![
            test_record("a", PluginScope::App, &["p1"], rights.clone()),
            test_record("b", PluginScope::App, &["p2"], rights),
        ];
        let f = crate::state::fake_with_plugins(&["p1", "p2"], records, hosts.clone());
        f.state.open(&ProjectId("p1".into()), Launch::Shell, None, &owner(), 80, 24).unwrap();
        (f.state, f.mem, hosts)
    }

    fn app(id: &str) -> Identity {
        crate::state::plugin(id, None)
    }

    fn not_refused(r: &Router<State>, s: &Arc<State>, c: &Caller, method: &str, params: Value) -> bool {
        r.dispatch(s, c, method, params).map_or_else(|e| e.code != ErrorCode::Refused, |_| true)
    }

    /// A plugin's backend calls the host methods and liveness only: every other method is refused, on the
    /// structural rule, whatever its grant would say.
    #[tokio::test]
    async fn a_plugin_is_refused_every_core_method() {
        let (s, _) = plugin_world();
        let r = crate::router();
        let c = caller(&s, app("a"));
        for m in agentloft_protocol::all_methods() {
            if agentloft_protocol::generate::is_plugin_method(m.name) {
                continue;
            }
            let err = r.dispatch(&s, &c, m.name, sample(m.name)).unwrap_err();
            assert_eq!(err.code, ErrorCode::Refused, "{}", m.name);
        }
        // Its own methods pass the grant check (and meet a stub).
        for method in ["system.ping", "host.ready", "host.notify", "host.files.read", "host.processes.exec"] {
            assert!(not_refused(&r, &s, &c, method, sample(method)), "{method}");
        }
    }

    /// A backend's send types no line: `typed` is bad params, whatever its value, before anything is sent.
    #[tokio::test]
    async fn a_backend_s_send_carries_no_typed_line() {
        let (s, mem) = plugin_world();
        let rights = crate::access::Rights {
            protocol: [agentloft_protocol::ProtocolRight::AgentsSend].into(),
            ..Default::default()
        };
        mem.set_plugin(Arc::new(test_record("s", PluginScope::App, &["p1"], rights)));
        let r = crate::router();
        let c = caller(&s, app("s"));
        for typed in [json!("go on"), json!(""), json!(3)] {
            let err = r
                .dispatch(&s, &c, "host.agents.send", json!({"terminal": 1, "text": "x", "typed": typed}))
                .unwrap_err();
            assert_eq!(err.code, ErrorCode::BadParams, "{typed}");
        }
        let without = r.dispatch(&s, &c, "host.agents.send", json!({"terminal": 1, "text": "x"}));
        assert!(without.is_ok(), "{without:?}");
    }

    /// A program a plugin started reaches the plugin commands and liveness, nothing else.
    #[tokio::test]
    async fn a_plugin_child_reaches_only_commands() {
        let (s, _) = plugin_world();
        let r = crate::router();
        let c = caller(&s, Identity::PluginChild { id: PluginId("a".into()), project: None, child: ChildId(1) });
        for m in agentloft_protocol::all_methods() {
            let reaches = agentloft_protocol::generate::is_plugin_child_method(m.name);
            let out = r.dispatch(&s, &c, m.name, sample(m.name));
            assert_eq!(out.map_or_else(|e| e.code != ErrorCode::Refused, |_| true), reaches, "{}", m.name);
        }
    }

    /// A project-scoped backend's project is its identity's: naming another is refused, naming none means its own.
    #[tokio::test]
    async fn a_project_host_cannot_name_another_project() {
        let (s, mem) = plugin_world();
        mem.set_plugin(Arc::new(test_record("a", PluginScope::Project, &["p1", "p2"], Default::default())));
        let r = crate::router();
        let c = caller(&s, Identity::Plugin { id: PluginId("a".into()), project: Some(ProjectId("p1".into())) });
        let timer = |project: Option<&str>| json!({"name": "t", "seconds": 60, "project": project});
        assert!(not_refused(&r, &s, &c, "host.timers.every", timer(None)));
        assert!(not_refused(&r, &s, &c, "host.timers.every", timer(Some("p1"))));
        let err = r.dispatch(&s, &c, "host.timers.every", timer(Some("p2"))).unwrap_err();
        assert_eq!(err.code, ErrorCode::Refused, "on in p2 too, but not its project");
    }

    /// An app-scoped backend names the project per call, and only one it is on in.
    #[tokio::test]
    async fn an_app_host_is_refused_a_project_where_it_is_off() {
        let (s, _) = plugin_world();
        let r = crate::router();
        let c = caller(&s, app("a"));
        let notify = |project: &str| json!({"text": "x", "project": project});
        assert!(not_refused(&r, &s, &c, "host.notify", notify("p1")));
        assert_eq!(r.dispatch(&s, &c, "host.notify", notify("p2")).unwrap_err().code, ErrorCode::Refused);
        assert_eq!(r.dispatch(&s, &c, "host.notify", notify("nope")).unwrap_err().code, ErrorCode::Refused);
    }

    /// The grant is read on every call: a plugin removed since its last call is nobody on the next.
    #[tokio::test]
    async fn a_disabled_plugin_is_refused_on_its_next_call() {
        let (s, mem) = plugin_world();
        let r = crate::router();
        let c = caller(&s, app("a"));
        assert!(not_refused(&r, &s, &c, "host.ready", sample("host.ready")));
        mem.set_plugin(Arc::new(test_record("a", PluginScope::App, &[], Default::default())));
        assert_eq!(r.dispatch(&s, &c, "host.ready", sample("host.ready")).unwrap_err().code, ErrorCode::Refused);
        mem.remove_plugin(&PluginId("a".into()));
        assert_eq!(r.dispatch(&s, &c, "system.ping", json!({})).unwrap_err().code, ErrorCode::Refused);
    }

    /// A `for` comes only from a plugin's link and names a call pending to it: from a client, or naming nothing
    /// pending, the call is refused before its grant is read.
    #[tokio::test]
    async fn a_for_from_a_client_or_a_spent_cause_is_refused() {
        let (s, _) = plugin_world();
        let r = crate::router();
        let ask = Ask { cause: Some(1), timeout_ms: None };
        let owner_call = r.handle(&s, &caller(&s, owner()), "system.ping", json!({}), ask);
        assert!(matches!(owner_call.answer, Answer::Now(Err(ref e)) if e.code == ErrorCode::Refused));
        let plugin_call = r.handle(&s, &caller(&s, app("a")), "host.ready", sample("host.ready"), ask);
        assert!(matches!(plugin_call.answer, Answer::Now(Err(ref e)) if e.code == ErrorCode::Refused), "not pending");
        let plain = r.handle(&s, &caller(&s, app("a")), "system.ping", json!({}), Ask::default());
        assert!(matches!(plain.answer, Answer::Now(Ok(_))));
    }

    /// A placement or plugin that does not exist is refused, even for the owner.
    #[tokio::test]
    async fn an_unknown_view_is_refused_for_the_owner() {
        let (s, _) = plugin_world();
        let r = crate::router();
        let c = caller(&s, owner());
        assert_eq!(r.dispatch(&s, &c, "view.attach", json!({"placement": 99})).unwrap_err().code, ErrorCode::Refused);
        let status = |p: &str| json!({"plugin": p});
        assert_eq!(r.dispatch(&s, &c, "plugin.status", status("nope")).unwrap_err().code, ErrorCode::Refused);
        assert!(r.dispatch(&s, &c, "plugin.status", status("a")).is_ok());
    }

    /// A request's after-work runs on its own answer: a sync call's runs when that call is answered, whatever
    /// waits beside it, and a failed call's never runs.
    #[tokio::test]
    async fn after_runs_when_its_own_answer_is_queued() {
        let (s, _) = plugin_world();
        let hits = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let mut r: Router<State> = Router::default();
        let h = hits.clone();
        r.add::<Ping>(move |_, c, _| {
            let h = h.clone();
            c.after_response(move || {
                h.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            });
            Ok(PingResult { protocol: 1 })
        });
        let c = caller(&s, owner());
        let first = r.handle(&s, &c, "system.ping", json!({}), Ask::default());
        assert_eq!(first.after.len(), 1, "its own");
        let second = r.handle(&s, &c, "system.ping", json!({}), Ask::default());
        assert_eq!(second.after.len(), 1, "not the first's as well");
        for f in first.after.into_iter().chain(second.after) {
            f();
        }
        assert_eq!(hits.load(std::sync::atomic::Ordering::SeqCst), 2);
    }

    /// A method that answers either way: at once through `dispatch` and `handle` alike, later only through
    /// `handle`, within its limit; a refusal of either kind is the call's answer, and the grant is checked first.
    #[tokio::test]
    async fn an_either_method_answers_now_or_later() {
        let (s, _) = plugin_world();
        let mut r: Router<State> = Router::default();
        r.add_either::<Ping>(Limit::taking(15), |_, caller, _| match caller.connection.0 {
            1 => Soon::Now(Ok(PingResult { protocol: 1 })),
            2 => Soon::Now(Err(HandlerError::failed("no"))),
            3 => Soon::Later(Box::new(|_, call| {
                let deadline = call.deadline;
                Box::pin(async move {
                    assert!(deadline <= Instant::now() + Duration::from_secs(15));
                    Ok(PingResult { protocol: 2 })
                })
            })),
            _ => Soon::Later(Box::new(|_, _| Box::pin(async { Err(HandlerError::failed("later no")) }))),
        });
        let on = |n: u32| Caller::new(owner(), ConnectionId(n), caller(&s, owner()).outbox.clone());
        assert_eq!(r.dispatch(&s, &on(1), "system.ping", json!({})).unwrap()["protocol"], 1);
        assert_eq!(r.dispatch(&s, &on(2), "system.ping", json!({})).unwrap_err().message, "no");
        assert_eq!(r.dispatch(&s, &on(3), "system.ping", json!({})).unwrap_err().code, ErrorCode::Failed);
        assert!(matches!(r.handle(&s, &on(1), "system.ping", json!({}), Ask::default()).answer, Answer::Now(Ok(_))));
        let Answer::Later { future, .. } = r.handle(&s, &on(3), "system.ping", json!({}), Ask::default()).answer else {
            panic!("deferred")
        };
        assert_eq!(future.await.0.unwrap()["protocol"], 2);
        let Answer::Later { future, .. } = r.handle(&s, &on(4), "system.ping", json!({}), Ask::default()).answer else {
            panic!("deferred")
        };
        assert_eq!(future.await.0.unwrap_err().message, "later no");
        let over = r.handle(&s, &on(3), "system.ping", json!({}), Ask { cause: None, timeout_ms: Some(60_001) });
        assert!(matches!(over.answer, Answer::Now(Err(ref e)) if e.code == ErrorCode::BadParams));
    }

    /// A deferred method's `timeoutMs` may not pass its most; within it, it narrows the default.
    #[tokio::test]
    async fn a_timeout_above_the_most_is_bad_params() {
        let (s, _) = plugin_world();
        let mut r: Router<State> = Router::default();
        r.add_later::<Ping>(Limit::DEFAULT, |_, _, _| Box::pin(async { Ok(PingResult { protocol: 1 }) }));
        let c = caller(&s, owner());
        let ask = |ms| Ask { cause: None, timeout_ms: Some(ms) };
        let over = r.handle(&s, &c, "system.ping", json!({}), ask(60_001));
        assert!(matches!(over.answer, Answer::Now(Err(ref e)) if e.code == ErrorCode::BadParams));
        let within = r.handle(&s, &c, "system.ping", json!({}), ask(500));
        let Answer::Later { deadline, future } = within.answer else { panic!("deferred") };
        assert!(deadline <= Instant::now() + Duration::from_millis(500));
        assert!(future.await.0.is_ok());
    }

    /// What a guest caused may not write, remove or rename files, sign in, open or reveal a terminal, offer a
    /// transfer, start a program or open a link; the same call caused by the owner passes the grant check.
    #[tokio::test]
    async fn a_guest_cause_is_refused_the_added_methods() {
        use agentloft_protocol::{CallFrom, CallId, FromPrincipal, GuestAccess};
        let (s, _, hosts) = plugin_world_with_hosts();
        let key = crate::plugins::ports::HostKey { plugin: PluginId("a".into()), project: None };
        let from = |principal| CallFrom {
            principal,
            client: Some(1),
            project: Some(ProjectId("p1".into())),
            chain: vec![],
            guest: None,
            handed: None,
            agent: None,
        };
        hosts.pend(key.clone(), CallId(5), from(FromPrincipal::Guest { access: GuestAccess::Read }));
        hosts.pend(key, CallId(6), from(FromPrincipal::Owner));
        let r = crate::router();
        let c = caller(&s, app("a"));
        let root = json!({"kind": "project", "project": "p1"});
        let added = [
            ("host.files.write", json!({"root": root, "path": "x", "bytes": ""})),
            ("host.files.remove", json!({"root": root, "path": "x"})),
            ("host.files.rename", json!({"root": root, "from": "x", "to": "y"})),
            ("host.files.makeFolder", json!({"root": root, "path": "x"})),
            ("host.files.trash", json!({"root": root, "path": "x", "client": 1})),
            ("host.files.open", json!({"project": "p1", "path": "x", "client": 1})),
            ("host.files.openWith", json!({"project": "p1", "path": "x", "client": 1})),
            ("host.files.reveal", json!({"project": "p1", "path": "x", "client": 1})),
            ("host.files.showTypes", json!({"client": 1})),
            (
                "host.oauth.authorize",
                agentloft_protocol::plugin::examples::example_params("host.oauth.authorize").unwrap(),
            ),
            ("host.terminals.open", json!({"launch": {"kind": "shell"}, "project": "p1"})),
            ("host.transfers.offer", json!({"path": "x", "project": "p1", "client": 1})),
            ("host.processes.spawn", json!({"argv": ["x"], "project": "p1"})),
            ("host.links.open", json!({"url": "https://example.dev", "client": 1})),
        ];
        let refused = |method: &str, params: &Value, call: u32| {
            let ask = Ask { cause: Some(call), timeout_ms: None };
            let d = r.handle(&s, &c, method, params.clone(), ask);
            matches!(d.answer, Answer::Now(Err(ref e)) if e.code == ErrorCode::Refused)
        };
        for (method, params) in &added {
            assert!(refused(method, params, 5), "{method} for a guest");
            assert!(!refused(method, params, 6), "{method} for the owner");
        }
        // Reading is not narrowed.
        let read = json!({"root": root, "path": "x"});
        assert!(!refused("host.files.read", &read, 5));
    }

    /// S41: a call a guest's act caused stays in the guest's project. A backend on in two projects, answering a guest
    /// of p1, is refused (`otherProject`) a target in p2, though its own grant reaches p2. The same call for the
    /// owner passes, and so does the guest's own project.
    #[tokio::test]
    async fn a_guest_cause_stays_in_the_guests_project() {
        use agentloft_protocol::{CallFrom, CallId, FromPrincipal, GuestAccess};
        let hosts = Arc::new(crate::plugins::fake::RecordingHosts::default());
        let rights = crate::access::Rights { files_read: true, ..Default::default() };
        let record = crate::plugins::record::test_record("a", PluginScope::App, &["p1", "p2"], rights);
        let f = crate::state::fake_with_plugins(&["p1", "p2"], vec![record], hosts.clone());
        let key = crate::plugins::ports::HostKey { plugin: PluginId("a".into()), project: None };
        let from = |principal| CallFrom {
            principal,
            client: Some(1),
            project: Some(ProjectId("p1".into())),
            chain: vec![],
            guest: None,
            handed: None,
            agent: None,
        };
        hosts.pend(key.clone(), CallId(5), from(FromPrincipal::Guest { access: GuestAccess::Read }));
        hosts.pend(key, CallId(6), from(FromPrincipal::Owner));
        let r = crate::router();
        let c = caller(&f.state, app("a"));
        let read = |project: &str, call: u32| {
            let params = json!({"root": {"kind": "project", "project": project}, "path": "x"});
            r.handle(&f.state, &c, "host.files.read", params, Ask { cause: Some(call), timeout_ms: None }).answer
        };
        let Answer::Now(Err(e)) = read("p2", 5) else { panic!("refused") };
        assert_eq!((e.code, e.reason.as_deref()), (ErrorCode::Refused, Some("otherProject")), "{e:?}");
        let passes = |a: Answer| !matches!(a, Answer::Now(Err(ref e)) if e.code == ErrorCode::Refused);
        assert!(passes(read("p1", 5)), "the guest's own project");
        assert!(passes(read("p2", 6)), "the owner's act reaches p2");
    }
}
