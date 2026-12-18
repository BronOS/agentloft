//! The runtime's own work, beside the ports: what the work handlers (`plugin.log`, `command.list`, processes,
//! kept timers) reach that no other area owns. [`Work::none`] is the stand-in: no data folder, nothing recorded.

use std::path::PathBuf;
use std::sync::Arc;

use agentloft_protocol::PluginId;

use super::hub::Deps;
use super::ports::{Hosts, PluginRecords};
use super::record::PluginRecord;

pub struct Work {
    /// The data folder; none in the stand-in.
    data: Option<PathBuf>,
    records: Option<Arc<dyn PluginRecords>>,
    #[allow(dead_code)]
    hosts: Option<Arc<dyn Hosts>>,
}

impl Work {
    /// The daemon's.
    pub fn build(deps: &Deps, hosts: Arc<dyn Hosts>) -> Arc<Work> {
        Arc::new(Work { data: Some(deps.data.clone()), records: Some(deps.records.clone()), hosts: Some(hosts) })
    }

    /// The stand-in: no data folder, no plugins.
    pub fn none() -> Work {
        Work { data: None, records: None, hosts: None }
    }

    /// A test's: this data folder and these records.
    #[cfg(test)]
    pub fn at(data: PathBuf, records: Arc<dyn PluginRecords>) -> Work {
        Work { data: Some(data), records: Some(records), hosts: None }
    }

    /// The last `lines` lines of a plugin's log, oldest first; none when it has no log.
    pub fn log_tail(&self, plugin: &PluginId, lines: usize) -> Vec<String> {
        let Some(data) = &self.data else { return Vec::new() };
        if !super::log::is_plugin_id(&plugin.0) {
            return Vec::new();
        }
        let path = agentloft_protocol::paths::plugin_dirs(data).logs.join(format!("{}.log", plugin.0));
        super::log::tail(&path, lines)
    }

    /// Every installed plugin's record.
    pub fn records(&self) -> Vec<Arc<PluginRecord>> {
        self.records.as_ref().map(|r| r.plugins()).unwrap_or_default()
    }
}
