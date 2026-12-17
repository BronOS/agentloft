//! Dispatch: the one enforcement point (foundations §2). A handler is registered per [`Method`] type, so its
//! capability and target come from the protocol declaration, never from the handler; every call parses the
//! params, looks up the caller's live grant (none: refused, nobody), reads the target, resolves it in the daemon's
//! state, checks the grant rule, and only then runs the handler.

use std::collections::HashMap;
use std::sync::Mutex;

use agentloft_protocol::{ErrorCode, Method, WireError, all_methods};
use serde_json::Value;

use crate::access::{Identity, Lookup, allows};
use crate::outbox::Outbox;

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
    after: Mutex<Vec<Box<dyn FnOnce() + Send>>>,
}

impl Caller {
    pub fn new(identity: Identity, connection: ConnectionId, outbox: Outbox) -> Caller {
        Caller { identity, connection, outbox, ticket: false, after: Mutex::new(Vec::new()) }
    }

    /// The same caller, marked as signed in by a window ticket.
    pub fn by_ticket(self) -> Caller {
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

type Entry<S> = Box<dyn Fn(&S, &Caller, Value) -> Result<Value, WireError> + Send + Sync>;

pub struct Router<S> {
    entries: HashMap<&'static str, Entry<S>>,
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
            // No grant (an ended guest, a removed device), an unknown target and one the caller may not touch all
            // get the same refusal, word for word: the answer must not tell a caller what exists.
            let grant = state.grant(&caller.identity);
            let resolved = state.resolve(&target);
            let allowed = match (&grant, &resolved) {
                (Some(grant), Some(resolved)) => allows(grant, M::CAPABILITY, resolved),
                _ => false,
            };
            if !allowed {
                // Every refused call is audited (foundations §2).
                crate::audit::refused(
                    caller.connection,
                    &caller.identity,
                    M::NAME,
                    M::CAPABILITY,
                    &target,
                    resolved.is_some(),
                );
                return Err(wire(ErrorCode::Refused, format!("{} requires {}", M::NAME, M::CAPABILITY.name())));
            }
            // A handler that refuses on a rule of its own (a late check, a missing approval, the wrong connection) is
            // audited as the grant's refusal is.
            let result = handler(state, caller, params).map_err(|e| {
                if e.0.code == ErrorCode::Refused {
                    crate::audit::refused(caller.connection, &caller.identity, M::NAME, M::CAPABILITY, &target, true);
                }
                e.0
            })?;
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
    use crate::state::{State, fake_state, guest, owner};
    use crate::terminal::fake::FakeScript;
    use agentloft_protocol::{
        DeviceId, Empty, GuestId, Launch, Ping, PingResult, ProjectId, ProjectInfo, ProjectUpdate, ServerMessage,
        TerminalAttach, TerminalAttachResult, TerminalClose, TerminalId, TerminalInput, TerminalOpen,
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
            | "access.pairLink"
            | "agents.list"
            | "daemon.stop"
            | "access.windowTicket" => json!({}),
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
            "project.update" => json!({"project": "p1", "name": "x"}),
            "project.remove" => json!({"project": "p1"}),
            "terminal.open" => json!({"project": "p1", "launch": {"kind": "shell"}, "cols": 80, "rows": 24}),
            "terminal.close" | "terminal.restart" | "terminal.detach" | "terminal.fit" => json!({"terminal": 1}),
            "terminal.rename" => json!({"terminal": 1, "title": "x"}),
            "terminal.attach" | "terminal.viewport" => json!({"terminal": 1, "cols": 80, "rows": 24}),
            "terminal.input" => json!({"terminal": 1, "data": "x"}),
            "client.appearance" => json!({"termFg": "#000000", "termBg": "#ffffff", "cursor": "#000000"}),
            "settings.set" => json!({"key": "cursorBlink", "value": false}),
            "access.invite" => json!({"project": "p1", "name": "x", "scope": "all", "tabs": [], "expires": "hour"}),
            "access.revokeInvite" => json!({"invite": "i1"}),
            "access.removeGuest" => json!({"guest": "g1"}),
            "access.removeDevice" => json!({"device": "d1"}),
            other => panic!("no sample params for {other}: add them here"),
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
            .collect();
        assert!(widening.contains(&"access.pairLink") && widening.contains(&"access.invite"), "{widening:?}");
        for method in widening {
            let err = r.dispatch(&s, &window, method, sample(method)).unwrap_err();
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
}
