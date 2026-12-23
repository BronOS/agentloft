//! Plugins: the manifest, the backend's calls (`host.*`, under the plugin principal on its own link), the owner's
//! plugin methods (`plugin.*`), the view channel (`view.*`), actions and commands, and `plugin.call`, the daemon's
//! calls to a backend. Every method and event is a [`crate::Method`] or [`crate::Event`] like any other, listed once
//! in the protocol's registry.

/// Declares a method: its unit type and its [`crate::Method`] impl.
macro_rules! method {
    ($ty:ident, $name:literal, $doc:literal, $cap:ident, $params:ty => $result:ty, |$p:ident| $target:expr) => {
        pub struct $ty;

        impl $crate::method::Method for $ty {
            const NAME: &'static str = $name;
            const DOC: &'static str = $doc;
            const CAPABILITY: $crate::capability::Capability = $crate::capability::Capability::$cap;
            type Params = $params;
            type Result = $result;
            fn target($p: &$params) -> $crate::capability::Target {
                $target
            }
        }
    };
}

/// Declares an event: its unit type and its [`crate::Event`] impl.
macro_rules! event {
    ($ty:ident, $topic:literal, $doc:literal, $cap:ident, $data:ty, |$d:ident| $target:expr) => {
        pub struct $ty;

        impl $crate::event::Event for $ty {
            const TOPIC: &'static str = $topic;
            const DOC: &'static str = $doc;
            const CAPABILITY: $crate::capability::Capability = $crate::capability::Capability::$cap;
            type Data = $data;
            fn target($d: &$data) -> $crate::capability::Target {
                $target
            }
        }
    };
}

mod action;
mod agent;
mod call;
mod command;
mod errors;
pub mod examples;
mod from;
mod host;
mod ids;
mod manage;
mod manifest;
mod signal;
pub mod since;
mod validate;
mod view;

pub use action::*;
pub use agent::*;
pub use call::*;
pub use command::*;
pub use errors::*;
pub use from::*;
pub use host::*;
pub use ids::*;
pub use manage::*;
pub use manifest::*;
pub use signal::*;
pub use validate::*;
pub use view::*;

/// The largest message a plugin's page, backend or service sends at once, measured on the serialized JSON of its
/// `data`: bigger bytes go by blob or stream. Above it the call is `limited`; nothing is cut.
pub const MAX_PLUGIN_MESSAGE: usize = 1024 * 1024;

/// `aloft`'s own subcommands: no plugin command may use one, as `aloft` answers them itself.
pub const ALOFT_COMMANDS: &[&str] = &["open", "overlay", "browser", "service", "plugin", "help", "hook"];

/// The names later steps take: only a plugin bundled with agentloft may use one (`agent` is its agents plugin's).
pub const LATER_COMMANDS: &[&str] = &["secrets", "agent", "room"];

/// Every reserved name: `aloft`'s own, then the later steps'. A plugin from anywhere but agentloft's bundle takes none.
pub const CORE_COMMANDS: &[&str] =
    &["open", "overlay", "browser", "service", "plugin", "help", "hook", "secrets", "agent", "room"];

/// Converts a project option to the grant check's target: the project when named, else nothing in particular (a
/// project-scoped backend's own project, or an app backend's own work).
pub(crate) fn project_target(project: &Option<crate::methods::ProjectId>) -> crate::capability::Target {
    match project {
        Some(p) => crate::capability::Target::Project(p.clone()),
        None => crate::capability::Target::None,
    }
}
