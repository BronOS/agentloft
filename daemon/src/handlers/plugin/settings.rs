//! A plugin's settings: the owner's page, and the backend's reads. Not built yet: every method answers `unavailable`.

use agentloft_protocol::{
    HostSettingsGet, HostSettingsSecret, HostSettingsWatch, PluginSettingsGet, PluginSettingsGrant, PluginSettingsSet,
};

use std::sync::Arc;

use crate::auth::Links;
use crate::router::Router;
use crate::state::State;

pub fn register(r: &mut Router<State>, _links: Arc<Links>) {
    super::stub::<PluginSettingsGet>(r);
    super::stub::<PluginSettingsSet>(r);
    super::stub::<PluginSettingsGrant>(r);
    super::stub::<HostSettingsGet>(r);
    super::stub::<HostSettingsSecret>(r);
    super::stub::<HostSettingsWatch>(r);
}
