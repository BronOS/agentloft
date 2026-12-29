//! Who caused a call to a plugin's backend, as the daemon attests it (never as a payload says). Every handler a
//! backend runs gets one; a backend's own requests made for it name the call (`for`), and the daemon applies the
//! narrower rights of that cause.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::PluginId;
use crate::methods::{ProjectId, TerminalId};

/// What a guest may do. Guests are read-only today: the daemon sends only `read`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum GuestAccess {
    Read,
    Write,
}

/// The principal behind a call.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum FromPrincipal {
    /// A person on an owner device.
    Owner,
    /// A guest watching the project.
    Guest { access: GuestAccess },
    /// `aloft` inside a terminal the daemon started.
    Agent { terminal: TerminalId },
    /// `aloft` at a shell prompt on this machine.
    LocalShell,
    /// Another plugin (a service call, a service event, its child's `aloft`).
    Plugin { plugin: PluginId },
}

/// The cause of a call, set by the daemon (`From` on the wire).
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[ts(rename = "From")]
pub struct CallFrom {
    pub principal: FromPrincipal,
    /// The client connection the person acted in, when there is one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub client: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub project: Option<ProjectId>,
    /// The plugins a service call passed through, oldest first, at most 8 (informational).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[ts(optional, as = "Option<Vec<PluginId>>")]
    pub chain: Vec<PluginId>,
    /// Set on a call a guest's act started further up a service chain (the principal is then the consumer plugin):
    /// the backend is narrowed for it as for that guest.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub guest: Option<GuestAccess>,
    /// Set on a service call that carries the owner's click, handed on by the calling plugin (still the principal): the
    /// window of that click. It allows one act there: the plugin's own sign-in, or its own view to the front.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub handed: Option<u32>,
    /// Set on a call that an agent's command started further up a service chain (the principal is then the plugin that
    /// called): the agent's terminal. It says who began it, and grants nothing.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub agent: Option<TerminalId>,
}

impl CallFrom {
    /// A cause a guest's act started, here or further up a service chain: the daemon narrows what the backend may do
    /// for it.
    pub fn is_guest(&self) -> bool {
        matches!(self.principal, FromPrincipal::Guest { .. }) || self.guest.is_some()
    }

    /// The guest's access a cause carries, if a guest's act started it.
    pub fn guest_access(&self) -> Option<GuestAccess> {
        match self.principal {
            FromPrincipal::Guest { access } => Some(access),
            _ => self.guest,
        }
    }

    /// The terminal of the agent whose command began this, here or further up a service chain.
    pub fn agent_behind(&self) -> Option<TerminalId> {
        match self.principal {
            FromPrincipal::Agent { terminal } => Some(terminal),
            _ => self.agent,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_agent_behind_a_call_goes_down_the_whole_chain() {
        let from = |principal, agent| CallFrom {
            principal,
            client: None,
            project: None,
            chain: vec![],
            guest: None,
            handed: None,
            agent,
        };
        let plugin = || FromPrincipal::Plugin { plugin: PluginId("dev.example.a".into()) };
        assert_eq!(from(FromPrincipal::Agent { terminal: TerminalId(7) }, None).agent_behind(), Some(TerminalId(7)));
        assert_eq!(from(plugin(), Some(TerminalId(7))).agent_behind(), Some(TerminalId(7)));
        assert_eq!(from(plugin(), None).agent_behind(), None);
        assert_eq!(from(FromPrincipal::Owner, None).agent_behind(), None);
    }
}
