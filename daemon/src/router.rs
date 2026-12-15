//! Dispatch: the one enforcement point (foundations §2). A handler is registered per [`Method`] type, so its
//! capability and target come from the protocol declaration, never from the handler; every call parses the
//! params, reads the target, checks the grant, and only then runs the handler.

use std::collections::HashMap;

use agentloft_protocol::{ErrorCode, Method, WireError, all_methods};
use serde_json::Value;

use crate::access::{Principal, allows};

type Entry<S> = Box<dyn Fn(&S, &Principal, Value) -> Result<Value, WireError> + Send + Sync>;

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

impl<S: 'static> Router<S> {
    /// Registers the handler of `M`. A second handler for the same method is a programming error.
    pub fn add<M: Method + 'static>(
        &mut self,
        handler: impl Fn(&S, &Principal, M::Params) -> Result<M::Result, String> + Send + Sync + 'static,
    ) {
        let entry: Entry<S> = Box::new(move |state, who, params| {
            // Params first: the target the grant is checked against is read out of them.
            let params: M::Params =
                serde_json::from_value(params).map_err(|e| wire(ErrorCode::BadParams, e.to_string()))?;
            let target = M::target(&params);
            if !allows(who, M::CAPABILITY, &target) {
                // Every refused call is audited (foundations §2); the skeleton's access log is stderr.
                eprintln!("access: refused {} ({}) for {:?} on {:?}", M::NAME, M::CAPABILITY.name(), who, target);
                return Err(wire(ErrorCode::Refused, format!("{} requires {}", M::NAME, M::CAPABILITY.name())));
            }
            let result = handler(state, who, params).map_err(|m| wire(ErrorCode::Failed, m))?;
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

    pub fn dispatch(&self, state: &S, who: &Principal, method: &str, params: Value) -> Result<Value, WireError> {
        match self.entries.get(method) {
            Some(entry) => entry(state, who, params),
            None => Err(wire(ErrorCode::UnknownMethod, format!("no method {method}"))),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use agentloft_protocol::{Ping, PingResult, ProjectId, ProjectRename, ProjectRenameResult};
    use serde_json::json;

    fn router() -> Router<()> {
        let mut r = Router::default();
        r.add::<Ping>(|_, _, _| Ok(PingResult { protocol: 1 }));
        r.add::<ProjectRename>(|_, _, p| Ok(ProjectRenameResult { project: p.project, name: p.name }));
        r
    }

    fn guest() -> Principal {
        Principal::Guest { project: ProjectId("p1".into()), write: true }
    }

    #[test]
    fn a_complete_router_misses_nothing() {
        assert!(router().missing().is_empty());
        let mut partial: Router<()> = Router::default();
        partial.add::<Ping>(|_, _, _| Ok(PingResult { protocol: 1 }));
        assert_eq!(partial.missing(), vec!["project.rename"]);
    }

    #[test]
    fn refused_before_the_handler_runs() {
        let mut r: Router<()> = Router::default();
        r.add::<ProjectRename>(|_, _, _| panic!("the handler ran for a refused caller"));
        let err = r.dispatch(&(), &guest(), "project.rename", json!({"project": "p1", "name": "x"})).unwrap_err();
        assert_eq!(err.code, ErrorCode::Refused);
    }

    #[test]
    fn bad_params_and_unknown_methods_are_answered() {
        let r = router();
        let err = r.dispatch(&(), &Principal::Owner, "project.rename", json!({"name": 3})).unwrap_err();
        assert_eq!(err.code, ErrorCode::BadParams);
        let err = r.dispatch(&(), &Principal::Owner, "project.delete", json!({})).unwrap_err();
        assert_eq!(err.code, ErrorCode::UnknownMethod);
    }

    #[test]
    fn the_owner_is_served() {
        let out = router().dispatch(&(), &Principal::Owner, "project.rename", json!({"project": "p1", "name": "x"}));
        assert_eq!(out.unwrap(), json!({"project": "p1", "name": "x"}));
    }
}
