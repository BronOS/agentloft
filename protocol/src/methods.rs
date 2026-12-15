//! The methods. To add one: its params and result types, a [`Method`] impl, and a line in [`registry!`]
//! below (which feeds both the generated TS and the capability table). The daemon then refuses to start
//! without a handler for it (`Router::check_complete`).

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::capability::{Capability, Target};
use crate::method::{Method, MethodInfo};

/// A project's id, minted by the daemon.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
pub struct ProjectId(pub String);

// ---- system.ping ----------------------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct PingParams {}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct PingResult {
    pub protocol: u32,
}

pub struct Ping;

impl Method for Ping {
    const NAME: &'static str = "system.ping";
    const DOC: &'static str = "Liveness check; answers the daemon's protocol version.";
    const CAPABILITY: Capability = Capability::Connected;
    type Params = PingParams;
    type Result = PingResult;
    fn target(_: &PingParams) -> Target {
        Target::None
    }
}

// ---- project.rename -------------------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct ProjectRenameParams {
    pub project: ProjectId,
    pub name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct ProjectRenameResult {
    pub project: ProjectId,
    pub name: String,
}

pub struct ProjectRename;

impl Method for ProjectRename {
    const NAME: &'static str = "project.rename";
    const DOC: &'static str = "Rename a project.";
    const CAPABILITY: Capability = Capability::ProjectEdit;
    type Params = ProjectRenameParams;
    type Result = ProjectRenameResult;
    fn target(params: &ProjectRenameParams) -> Target {
        Target::Project(params.project.clone())
    }
}

// ---- the registry ---------------------------------------------------------------------------------------

/// Lists every method once. `methods` feeds the generated `Methods` map and the capability table; `types`
/// lists every type the TS file declares (a method's params or result missing here fails the
/// `every_method_type_is_declared` test, so the list cannot fall behind).
macro_rules! registry {
    (methods: [$($m:ty),* $(,)?], types: [$($t:ty),* $(,)?] $(,)?) => {
        /// Every method, in registry order.
        pub fn all_methods() -> Vec<MethodInfo> {
            vec![$(MethodInfo::of::<$m>()),*]
        }

        /// The TS declaration of every protocol type, in registry order.
        pub(crate) fn ts_declarations(cfg: &ts_rs::Config) -> Vec<(String, String)> {
            vec![$((<$t as TS>::name(cfg), <$t as TS>::decl(cfg))),*]
        }
    };
}

registry! {
    methods: [Ping, ProjectRename],
    types: [
        serde_json::Value,
        ProjectId,
        PingParams,
        PingResult,
        ProjectRenameParams,
        ProjectRenameResult,
        crate::envelope::PrincipalKind,
        crate::envelope::ErrorCode,
        crate::envelope::WireError,
        crate::envelope::ClientMessage,
        crate::envelope::ServerMessage,
    ],
}
