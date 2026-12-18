//! Installing and managing plugins: link, stage, approve, enable, guests, picks, uninstall, setup, the index.
//! Not built yet: every method answers `unavailable`.

use agentloft_protocol::{
    PluginApprove, PluginCheck, PluginDiscard, PluginEnable, PluginIndexList, PluginLink, PluginList, PluginPick,
    PluginSetup, PluginStage, PluginStaged, PluginUninstall, PluginVisibility,
};

use std::sync::Arc;

use crate::auth::Links;
use crate::router::Router;
use crate::state::State;

pub fn register(r: &mut Router<State>, _links: Arc<Links>) {
    super::stub::<PluginList>(r);
    super::stub::<PluginLink>(r);
    super::stub::<PluginStage>(r);
    super::stub::<PluginStaged>(r);
    super::stub::<PluginApprove>(r);
    super::stub::<PluginDiscard>(r);
    super::stub::<PluginEnable>(r);
    super::stub::<PluginVisibility>(r);
    super::stub::<PluginPick>(r);
    super::stub::<PluginUninstall>(r);
    super::stub::<PluginCheck>(r);
    super::stub::<PluginSetup>(r);
    super::stub::<PluginIndexList>(r);
}
