use serde::Serialize;
use serde::de::DeserializeOwned;
use ts_rs::TS;

use crate::capability::{Capability, Target};

/// One protocol method. `CAPABILITY` and `target` have no defaults on purpose: a method that does not declare
/// what it requires and what it acts on does not compile (see the crate docs).
pub trait Method {
    /// The wire name, `area.verb`.
    const NAME: &'static str;
    /// One line for the generated capability table.
    const DOC: &'static str;
    /// The right a caller must hold.
    const CAPABILITY: Capability;
    type Params: Serialize + DeserializeOwned + TS;
    type Result: Serialize + DeserializeOwned + TS;
    /// What the request acts on, for the grant check. Read from the params only: the caller's identity never
    /// comes from a payload.
    fn target(params: &Self::Params) -> Target;
}

/// A method as data, for the generated files and for the daemon's "every method has a handler" check.
#[derive(Debug, Clone)]
pub struct MethodInfo {
    pub name: &'static str,
    pub doc: &'static str,
    pub capability: Capability,
    /// The TS names of the params and result types.
    pub params_ts: String,
    pub result_ts: String,
}

impl MethodInfo {
    pub fn of<M: Method>() -> Self {
        let cfg = ts_rs::Config::new();
        MethodInfo {
            name: M::NAME,
            doc: M::DOC,
            capability: M::CAPABILITY,
            params_ts: <M::Params as TS>::name(&cfg),
            result_ts: <M::Result as TS>::name(&cfg),
        }
    }
}
