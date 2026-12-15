use serde::Serialize;
use serde::de::DeserializeOwned;
use ts_rs::TS;

use crate::capability::{Capability, Target};

/// One event the daemon pushes to connections (foundations §6, "event `{ topic, seq, data }`"). Like
/// [`crate::Method`], `CAPABILITY` and `target` have no defaults: an event that does not say who may see it does not
/// compile. A connection receives an event only when the grant rule allows its principal `CAPABILITY` on the
/// resolved target, checked at the connection's one outgoing sink.
pub trait Event {
    /// The wire topic, `area.noun`.
    const TOPIC: &'static str;
    /// One line for the generated capability table.
    const DOC: &'static str;
    /// The right a connection must hold to receive it.
    const CAPABILITY: Capability;
    type Data: Serialize + DeserializeOwned + TS;
    /// What the event is about, for the grant check. Read from the data only.
    fn target(data: &Self::Data) -> Target;
}

/// An event as data, for the generated files.
#[derive(Debug, Clone)]
pub struct EventInfo {
    pub topic: &'static str,
    pub doc: &'static str,
    pub capability: Capability,
    /// The TS name of the data type.
    pub data_ts: String,
}

impl EventInfo {
    pub fn of<E: Event>() -> Self {
        EventInfo {
            topic: E::TOPIC,
            doc: E::DOC,
            capability: E::CAPABILITY,
            data_ts: <E::Data as TS>::name(&ts_rs::Config::new()),
        }
    }
}
